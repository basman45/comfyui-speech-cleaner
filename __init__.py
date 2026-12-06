import os
import json
import hashlib
import subprocess
import urllib.request
import numpy as np
import torch
import soundfile as sf
from scipy.signal import resample_poly
from scipy.ndimage import median_filter
from math import gcd
import folder_paths
import sherpa_onnx

WEB_DIRECTORY = "./web"

_GH = "/".join(["https:/", "github.com", "k2-fsa", "sherpa-onnx", "releases", "download", ""])
VAD_MODEL_URL = _GH + "asr-models/silero_vad.onnx"

EMBEDDING_MODELS = {
    "3dspeaker_eres2net_large (максимальная точность тембра)": {
        "filename": "3dspeaker_speech_eres2net_large_sv_zh-cn_3dspeaker_16k.onnx",
        "url": _GH + "speaker-recongition-models/3dspeaker_speech_eres2net_large_sv_zh-cn_3dspeaker_16k.onnx",
    },
    "wespeaker_resnet34 (глубокий тембр)": {
        "filename": "wespeaker_en_voxceleb_resnet34.onnx",
        "url": _GH + "speaker-recongition-models/wespeaker_en_voxceleb_resnet34.onnx",
    },
    "3dspeaker_eres2net_base (быстрая)": {
        "filename": "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx",
        "url": _GH + "speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx",
    },
}

STITCH_MODES = [
    "sync_tracks (синхронные с тишиной)",
    "room_tone_bed (синхронные с мягким фоном комнаты)",
    "compact_concat (склеить реплики подряд с паузой)",
]

EXPORT_FORMATS = ["wav", "flac", "mp3"]
MP3_BITRATES = ["128k", "192k", "256k", "320k"]

def _download_file(url: str, dst_path: str):
    tmp_path = dst_path + ".part"
    print(f"[SpeakerSplitter] Скачиваю модель: {url}")
    urllib.request.urlretrieve(url, tmp_path)
    os.replace(tmp_path, dst_path)

def _ensure_models(emb_choice: str):
    models_root = os.path.join(folder_paths.models_dir, "speaker_splitter")
    os.makedirs(models_root, exist_ok=True)

    vad_model = os.path.join(models_root, "silero_vad.onnx")
    if not os.path.exists(vad_model):
        _download_file(VAD_MODEL_URL, vad_model)

    emb_info = EMBEDDING_MODELS[emb_choice]
    emb_model = os.path.join(models_root, emb_info["filename"])
    if not os.path.exists(emb_model):
        _download_file(emb_info["url"], emb_model)

    return vad_model, emb_model

def _get_speech_intervals(mono_16k: np.ndarray, vad_model: str, min_silence_sec: float, min_speech_sec: float):
    vad_config = sherpa_onnx.VadModelConfig(
        silero_vad=sherpa_onnx.SileroVadModelConfig(
            model=vad_model,
            threshold=0.40,
            min_silence_duration=float(min_silence_sec),
            min_speech_duration=float(min_speech_sec),
            window_size=512,
        ),
        sample_rate=16000,
        num_threads=2,
    )
    vad = sherpa_onnx.VoiceActivityDetector(vad_config, buffer_size_in_seconds=60.0)

    win = 512
    intervals = list()
    for i in range(0, len(mono_16k), win):
        chunk = mono_16k[i:i + win]
        if len(chunk) < win:
            chunk = np.pad(chunk, (0, win - len(chunk)))
        vad.accept_waveform(chunk)
        while not vad.empty():
            seg = vad.front
            intervals.append((seg.start / 16000.0, (seg.start + len(seg.samples)) / 16000.0))
            vad.pop()

    vad.flush()
    while not vad.empty():
        seg = vad.front
        intervals.append((seg.start / 16000.0, (seg.start + len(seg.samples)) / 16000.0))
        vad.pop()

    return intervals

def _extract_window_emb(extractor, audio_slice: np.ndarray) -> np.ndarray:
    if len(audio_slice) < 4000:
        reps = int(np.ceil(4000 / max(1, len(audio_slice))))
        audio_slice = np.tile(audio_slice, reps)[:4000]
    stream = extractor.create_stream()
    stream.accept_waveform(16000, audio_slice)
    stream.input_finished()
    emb = np.array(extractor.compute(stream), dtype=np.float32)
    return emb / (np.linalg.norm(emb) + 1e-8)

def _timbre_diarization(
    mono_16k: np.ndarray,
    vad_model: str,
    emb_model: str,
    min_silence_sec: float,
    min_speech_sec: float,
    merge_same_sec: float,
    pad_sec: float,
    swap_speakers: bool,
):
    total_dur = len(mono_16k) / 16000.0
    speech_intervals = _get_speech_intervals(mono_16k, vad_model, min_silence_sec, min_speech_sec)
    if not speech_intervals:
        return list()

    step_sec = 0.10
    win_sec = 1.00
    half_win = win_sec * 0.5

    active_times = list()
    for (s_t, e_t) in speech_intervals:
        t = s_t + 0.05
        while t < e_t:
            active_times.append(t)
            t += step_sec
        if not active_times or active_times[-1] < e_t - 0.03:
            active_times.append(max(s_t, e_t - 0.03))

    if len(active_times) == 1:
        spk = 1 if swap_speakers else 0
        return [{"start": round(speech_intervals[0][0], 3), "end": round(speech_intervals[0][1], 3), "speaker": spk}]

    extractor_config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=emb_model, num_threads=2)
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(extractor_config)

    embeddings = list()
    for t in active_times:
        cur_s, cur_e = 0.0, total_dur
        for (s_t, e_t) in speech_intervals:
            if s_t <= t <= e_t:
                cur_s, cur_e = s_t, e_t
                break

        w_start = max(cur_s, t - half_win)
        w_end = min(cur_e, t + half_win)
        if (w_end - w_start) < 0.50:
            w_start = max(0.0, t - 0.35)
            w_end = min(total_dur, t + 0.35)

        s_idx = int(round(w_start * 16000))
        e_idx = int(round(w_end * 16000))
        embeddings.append(_extract_window_emb(extractor, mono_16k[s_idx:e_idx]))

    X = np.vstack(embeddings)

    sim = np.clip(np.dot(X, X.T), 0.0, 1.0)
    np.fill_diagonal(sim, 0.0)
    deg = np.sum(sim, axis=1) + 1e-8
    d_inv_sqrt = np.diag(1.0 / np.sqrt(deg))
    laplacian_norm = d_inv_sqrt @ sim @ d_inv_sqrt

    eigvals, eigvecs = np.linalg.eigh(laplacian_norm)
    fiedler = eigvecs[:, -2]
    frame_labels = (fiedler >= 0.0).astype(np.int32)

    if len(frame_labels) >= 5:
        frame_labels = median_filter(frame_labels, size=5, mode="nearest")

    if frame_labels[0] != 0:
        frame_labels = 1 - frame_labels

    raw_turns = list()
    for (s_t, e_t) in speech_intervals:
        idxs = [k for k, ft in enumerate(active_times) if s_t <= ft <= e_t]
        if not idxs:
            continue

        cur_spk = int(frame_labels[idxs[0]])
        seg_start = s_t
        for prev_k, cur_k in zip(idxs[:-1], idxs[1:]):
            if int(frame_labels[cur_k]) != cur_spk:
                mid_t = (active_times[prev_k] + active_times[cur_k]) * 0.5
                raw_turns.append({"start": seg_start, "end": mid_t, "speaker": cur_spk})
                seg_start = mid_t
                cur_spk = int(frame_labels[cur_k])
        raw_turns.append({"start": seg_start, "end": e_t, "speaker": cur_spk})

    merged = list()
    for turn in raw_turns:
        if (
            merged
            and merged[-1]["speaker"] == turn["speaker"]
            and (turn["start"] - merged[-1]["end"]) <= float(merge_same_sec)
        ):
            merged[-1]["end"] = turn["end"]
        else:
            merged.append(turn.copy())

    if len(merged) >= 3:
        cleaned = [merged[0]]
        for i in range(1, len(merged) - 1):
            if (merged[i]["end"] - merged[i]["start"]) < 0.35 and cleaned[-1]["speaker"] == merged[i + 1]["speaker"]:
                cleaned[-1]["end"] = merged[i + 1]["end"]
            elif cleaned[-1]["speaker"] == merged[i]["speaker"] and (merged[i]["start"] - cleaned[-1]["end"]) <= float(merge_same_sec):
                cleaned[-1]["end"] = merged[i]["end"]
            else:
                cleaned.append(merged[i])
        if cleaned[-1]["speaker"] == merged[-1]["speaker"] and (merged[-1]["start"] - cleaned[-1]["end"]) <= float(merge_same_sec):
            cleaned[-1]["end"] = merged[-1]["end"]
        else:
            cleaned.append(merged[-1])
        merged = cleaned

    final_turns = list()
    for idx, turn in enumerate(merged):
        spk = 1 - turn["speaker"] if swap_speakers else turn["speaker"]
        prev_end = merged[idx - 1]["end"] if idx > 0 else 0.0
        next_start = merged[idx + 1]["start"] if idx + 1 < len(merged) else total_dur

        mid_prev = (prev_end + turn["start"]) * 0.5 if idx > 0 else 0.0
        mid_next = (turn["end"] + next_start) * 0.5 if idx + 1 < len(merged) else total_dur

        safe_start = round(max(mid_prev, turn["start"] - pad_sec), 3)
        safe_end = round(min(mid_next, turn["end"] + pad_sec), 3)
        if safe_end > safe_start:
            final_turns.append({"start": safe_start, "end": safe_end, "speaker": int(spk)})

    return final_turns

def _compute_peaks(mono: np.ndarray, num_bins: int = 600) -> list:
    if len(mono) == 0:
        return [0.0] * num_bins
    chunks = np.array_split(np.abs(mono), num_bins)
    peaks = [float(c.max()) if len(c) > 0 else 0.0 for c in chunks]
    max_p = max(peaks) if max(peaks) > 1e-6 else 1.0
    return [round(p / max_p, 4) for p in peaks]

def _audio_fingerprint(mono: np.ndarray, sample_rate: int) -> str:
    step = max(1, len(mono) // 2000)
    sample_bytes = mono[::step].tobytes() + str(sample_rate).encode()
    return hashlib.md5(sample_bytes).hexdigest()[:12]

def _apply_fades(chunk: torch.Tensor, fade_samples: int) -> torch.Tensor:
    chunk_len = chunk.shape[-1]
    if fade_samples > 0 and chunk_len > fade_samples * 2:
        fade_in = torch.linspace(0.0, 1.0, fade_samples, device=chunk.device, dtype=chunk.dtype)
        fade_out = torch.linspace(1.0, 0.0, fade_samples, device=chunk.device, dtype=chunk.dtype)
        chunk[:, :fade_samples] *= fade_in
        chunk[:, -fade_samples:] *= fade_out
    return chunk

def _build_room_tone(wav_b: torch.Tensor, turns, total_samples: int, sample_rate: int) -> torch.Tensor:
    mask = torch.ones(total_samples, dtype=torch.bool, device=wav_b.device)
    for t in turns:
        if t.get("speaker", -1) in (0, 1):
            s = max(0, int(round(t["start"] * sample_rate)))
            e = min(total_samples, int(round(t["end"] * sample_rate)))
            mask[s:e] = False

    quiet = wav_b[:, mask]
    if quiet.shape[-1] < int(0.1 * sample_rate):
        return torch.zeros_like(wav_b)

    rms = quiet.pow(2).mean().sqrt().item()
    if rms > 0.003:
        quiet = quiet * (0.003 / rms)

    repeats = (total_samples // quiet.shape[-1]) + 2
    return quiet.repeat(1, repeats)[:, :total_samples]

def _save_temp_preview(wav_tensor: torch.Tensor, sample_rate: int, filename: str) -> dict:
    temp_dir = folder_paths.get_temp_directory()
    os.makedirs(temp_dir, exist_ok=True)
    full_path = os.path.join(temp_dir, filename)
    data = np.clip(wav_tensor.detach().cpu().numpy().T, -1.0, 1.0).astype(np.float32)
    sf.write(full_path, data, sample_rate, format="WAV", subtype="PCM_16")
    return {"filename": filename, "subfolder": "", "type": "temp"}

def _save_audio_with_codec(wav_tensor: torch.Tensor, sample_rate: int, full_path: str, fmt: str, mp3_bitrate: str):
    os.makedirs(os.path.dirname(full_path), exist_ok=True)
    data = np.clip(wav_tensor.detach().cpu().numpy().T, -1.0, 1.0).astype(np.float32)

    if fmt == "wav":
        sf.write(full_path, data, sample_rate, format="WAV", subtype="PCM_16")
    elif fmt == "flac":
        sf.write(full_path, data, sample_rate, format="FLAC", subtype="PCM_16")
    elif fmt == "mp3":
        try:
            sf.write(full_path, data, sample_rate, format="MP3")
        except Exception:
            tmp_wav = full_path + ".tmp.wav"
            sf.write(tmp_wav, data, sample_rate, format="WAV", subtype="PCM_16")
            try:
                subprocess.run(
                    ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", tmp_wav, "-codec:a", "libmp3lame", "-b:a", mp3_bitrate, full_path],
                    check=True,
                )
            finally:
                if os.path.exists(tmp_wav):
                    os.remove(tmp_wav)

def _get_next_counter(out_dir: str, base_prefix: str) -> int:
    if not os.path.exists(out_dir):
        return 1
    max_num = 0
    for fn in os.listdir(out_dir):
        if fn.startswith(base_prefix + "_"):
            rest = fn[len(base_prefix) + 1:]
            num_part = rest.split("_")[0].split(".")[0]
            if num_part.isdigit():
                max_num = max(max_num, int(num_part))
    return max_num + 1

class SpeakerSplitterNode:
    DESCRIPTION = (
        "Автоматически разделяет голоса двух собеседников по тембру (скользящее окно тембра + спектральная кластеризация + Silero VAD), "
        "показывает интерактивный график волны с бегущим ползунком и плеером для точной настройки границ до 0.01 с, выгружает 2 дорожки в WAV, FLAC или MP3."
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "audio": ("AUDIO", {"tooltip": "Входной аудиопоток с диалогом двух собеседников."}),
                "embedding_model": (list(EMBEDDING_MODELS.keys()), {"tooltip": "Модель извлечения тембра голоса (eres2net_large точнее всего)."}),
                "pause_split_sec": ("FLOAT", {"default": 0.20, "min": 0.03, "max": 2.00, "step": 0.01, "tooltip": "Порог паузы между предложениями (сек)."}),
                "min_phrase_sec": ("FLOAT", {"default": 0.15, "min": 0.05, "max": 1.50, "step": 0.01, "tooltip": "Минимальная длина речевого фрагмента (сек)."}),
                "merge_same_speaker_sec": ("FLOAT", {"default": 0.60, "min": 0.00, "max": 3.00, "step": 0.05, "tooltip": "Склеивать подряд идущие реплики одного тембра, если пауза меньше этого значения."}),
                "stitch_mode": (STITCH_MODES, {"tooltip": "Режим сборки дорожек: синхронно с тишиной, с мягким фоном комнаты или подряд без пауз."}),
                "gap_between_phrases_sec": ("FLOAT", {"default": 0.25, "min": 0.00, "max": 2.00, "step": 0.05, "tooltip": "Пауза между репликами в режиме compact_concat."}),
                "pad_ms": ("INT", {"default": 60, "min": 0, "max": 300, "step": 10, "tooltip": "Запас по краям реплик (мс) в сторону паузы."}),
                "fade_ms": ("INT", {"default": 20, "min": 0, "max": 150, "step": 5, "tooltip": "Плавный фейд на стыках (мс) для защиты от щелчков."}),
                "swap_speakers": ("BOOLEAN", {"default": False, "tooltip": "Поменять местами Speaker 1 и Speaker 2."}),
                "save_tracks": ("BOOLEAN", {"default": True, "tooltip": "Автоматически сохранять обе дорожки в ComfyUI/output."}),
                "filename_prefix": ("STRING", {"default": "audio_split/2lines/dialogue", "tooltip": "Путь и префикс имени файла внутри ComfyUI/output."}),
                "export_format": (EXPORT_FORMATS, {"tooltip": "Формат сохраняемых файлов: WAV, FLAC или MP3."}),
                "mp3_bitrate": (MP3_BITRATES, {"default": "192k", "tooltip": "Битрейт при экспорте в MP3."}),
            },
            "optional": {
                "segments_json": ("STRING", {"default": "", "multiline": False, "tooltip": "Ручные правки границ с интерактивного графика."}),
            },
        }

    RETURN_TYPES = ("AUDIO", "AUDIO", "STRING", "STRING")
    RETURN_NAMES = ("speaker_1", "speaker_2", "timeline", "saved_paths")
    OUTPUT_NODE = True
    FUNCTION = "split"
    CATEGORY = "audio"

    def split(
        self,
        audio,
        embedding_model,
        pause_split_sec,
        min_phrase_sec,
        merge_same_speaker_sec,
        stitch_mode,
        gap_between_phrases_sec,
        pad_ms,
        fade_ms,
        swap_speakers,
        save_tracks,
        filename_prefix,
        export_format,
        mp3_bitrate,
        segments_json="",
    ):
        waveform = audio["waveform"]
        sample_rate = int(audio["sample_rate"])
        batch_size, num_channels, total_samples = waveform.shape
        total_dur = total_samples / float(sample_rate)

        pad_sec = pad_ms / 1000.0
        fade_samples = int(round((fade_ms / 1000.0) * sample_rate))
        gap_samples = int(round(gap_between_phrases_sec * sample_rate))

        is_compact = stitch_mode.startswith("compact_concat")
        is_room_tone = stitch_mode.startswith("room_tone_bed")

        base_output_dir = os.path.abspath(folder_paths.get_output_directory())
        clean_prefix = filename_prefix.replace(chr(92), "/").lstrip("/")
        sub_dir = os.path.dirname(clean_prefix)
        name_stem = os.path.basename(clean_prefix) or "dialogue"
        target_dir = os.path.abspath(os.path.join(base_output_dir, sub_dir))
        if not target_dir.startswith(base_output_dir):
            raise ValueError("Сохранение за пределами папки ComfyUI/output запрещено.")

        counter = _get_next_counter(target_dir, name_stem)

        batch_spk1 = list()
        batch_spk2 = list()
        timeline_lines = list()
        saved_files_log = list()
        ui_payload = {
            "duration": round(total_dur, 4),
            "peaks": list(),
            "segments": list(),
            "audio_id": "",
        }

        for b in range(batch_size):
            mono = waveform[b].mean(dim=0).detach().cpu().numpy().astype(np.float32)
            cur_id = _audio_fingerprint(mono, sample_rate)

            manual_turns = None
            if segments_json and segments_json.strip():
                try:
                    parsed = json.loads(segments_json)
                    if parsed.get("audio_id") == cur_id and isinstance(parsed.get("segments"), list):
                        manual_turns = parsed["segments"]
                except Exception:
                    manual_turns = None

            if manual_turns is not None:
                turns = [
                    {
                        "start": round(max(0.0, float(t["start"])), 3),
                        "end": round(min(total_dur, float(t["end"])), 3),
                        "speaker": int(t["speaker"]),
                    }
                    for t in manual_turns
                    if float(t["end"]) > float(t["start"])
                ]
            else:
                vad_model, emb_model = _ensure_models(embedding_model)
                if sample_rate != 16000:
                    g = gcd(16000, sample_rate)
                    mono_16k = resample_poly(mono, 16000 // g, sample_rate // g).astype(np.float32)
                else:
                    mono_16k = mono

                turns = _timbre_diarization(
                    mono_16k=mono_16k,
                    vad_model=vad_model,
                    emb_model=emb_model,
                    min_silence_sec=pause_split_sec,
                    min_speech_sec=min_phrase_sec,
                    merge_same_sec=merge_same_speaker_sec,
                    pad_sec=pad_sec,
                    swap_speakers=swap_speakers,
                )

            if is_compact:
                pieces_1 = list()
                pieces_2 = list()
                silence_gap = torch.zeros((num_channels, gap_samples), device=waveform.device, dtype=waveform.dtype)
                for turn in turns:
                    spk = turn["speaker"]
                    lbl = "Mute" if spk == -1 else f"Speaker {spk + 1}"
                    timeline_lines.append(f"[{turn['start']:05.2f}s - {turn['end']:05.2f}s] {lbl}")
                    if spk not in (0, 1):
                        continue
                    s_idx = max(0, int(round(turn["start"] * sample_rate)))
                    e_idx = min(total_samples, int(round(turn["end"] * sample_rate)))
                    if e_idx <= s_idx:
                        continue
                    chunk = _apply_fades(waveform[b, :, s_idx:e_idx].clone(), fade_samples)
                    target_list = pieces_1 if spk == 0 else pieces_2
                    if target_list and gap_samples > 0:
                        target_list.append(silence_gap)
                    target_list.append(chunk)

                min_len = int(0.1 * sample_rate)
                t1 = torch.cat(pieces_1, dim=-1) if pieces_1 else torch.zeros((num_channels, min_len), device=waveform.device, dtype=waveform.dtype)
                t2 = torch.cat(pieces_2, dim=-1) if pieces_2 else torch.zeros((num_channels, min_len), device=waveform.device, dtype=waveform.dtype)
            else:
                if is_room_tone:
                    bed = _build_room_tone(waveform[b], turns, total_samples, sample_rate)
                    t1 = bed.clone()
                    t2 = bed.clone()
                else:
                    t1 = torch.zeros_like(waveform[b])
                    t2 = torch.zeros_like(waveform[b])

                for turn in turns:
                    spk = turn["speaker"]
                    lbl = "Mute" if spk == -1 else f"Speaker {spk + 1}"
                    timeline_lines.append(f"[{turn['start']:05.2f}s - {turn['end']:05.2f}s] {lbl}")
                    if spk not in (0, 1):
                        continue
                    s_idx = max(0, int(round(turn["start"] * sample_rate)))
                    e_idx = min(total_samples, int(round(turn["end"] * sample_rate)))
                    if e_idx <= s_idx:
                        continue
                    chunk = _apply_fades(waveform[b, :, s_idx:e_idx].clone(), fade_samples)
                    if spk == 0:
                        t1[:, s_idx:e_idx] = chunk
                    else:
                        t2[:, s_idx:e_idx] = chunk

            batch_spk1.append(t1)
            batch_spk2.append(t2)

            if b == 0:
                prev_orig = _save_temp_preview(waveform[b], sample_rate, f"splitter_orig_{cur_id}.wav")
                prev_s1 = _save_temp_preview(t1, sample_rate, f"splitter_s1_{cur_id}.wav")
                prev_s2 = _save_temp_preview(t2, sample_rate, f"splitter_s2_{cur_id}.wav")
                ui_payload = {
                    "audio_id": cur_id,
                    "duration": round(total_dur, 4),
                    "peaks": _compute_peaks(mono, 600),
                    "segments": turns,
                    "audio_orig": prev_orig,
                    "audio_s1": prev_s1,
                    "audio_s2": prev_s2,
                }

            if save_tracks:
                idx_str = f"{counter + b:05d}"
                file_1 = os.path.join(target_dir, f"{name_stem}_{idx_str}_speaker_1.{export_format}")
                file_2 = os.path.join(target_dir, f"{name_stem}_{idx_str}_speaker_2.{export_format}")
                _save_audio_with_codec(t1, sample_rate, file_1, export_format, mp3_bitrate)
                _save_audio_with_codec(t2, sample_rate, file_2, export_format, mp3_bitrate)
                saved_files_log.extend([file_1, file_2])

        max_len1 = max(t.shape[-1] for t in batch_spk1)
        max_len2 = max(t.shape[-1] for t in batch_spk2)
        out_spk1 = torch.stack([torch.nn.functional.pad(t, (0, max_len1 - t.shape[-1])) for t in batch_spk1], dim=0)
        out_spk2 = torch.stack([torch.nn.functional.pad(t, (0, max_len2 - t.shape[-1])) for t in batch_spk2], dim=0)

        timeline_str = "\n".join(timeline_lines) if timeline_lines else "Речь не обнаружена"
        saved_str = "\n".join(saved_files_log) if saved_files_log else "Автосохранение отключено"

        return {
            "ui": {"splitter_data": [ui_payload]},
            "result": (
                {"waveform": out_spk1, "sample_rate": sample_rate},
                {"waveform": out_spk2, "sample_rate": sample_rate},
                timeline_str,
                saved_str,
            ),
        }

NODE_CLASS_MAPPINGS = {
    "SpeakerSplitterNode": SpeakerSplitterNode,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "SpeakerSplitterNode": "Speaker Splitter 1.0 (Разделить 2 голоса)",
}
