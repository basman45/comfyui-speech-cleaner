export function createWaveformEditor(onUpdateCallback, onTriggerSplitCallback) {
    const container = document.createElement("div");
    container.style.cssText =
        "display:flex;flex-direction:column;gap:6px;background:#14171d;border:1px solid #2e3440;border-radius:6px;padding:8px;margin-top:4px;user-select:none;font-family:sans-serif;font-size:11px;color:#d8dee9;";

    const makeBtn = (label, title, bg = "#252a34", border = "#3b4252") => {
        const b = document.createElement("button");
        b.textContent = label;
        b.title = title;
        b.style.cssText = `background:${bg};color:#eceff4;border:1px solid ${border};border-radius:4px;padding:3px 7px;cursor:pointer;font-size:10px;font-weight:bold;`;
        b.onmouseenter = () => (b.style.filter = "brightness(1.2)");
        b.onmouseleave = () => (b.style.filter = "none");
        return b;
    };

    const topBar = document.createElement("div");
    topBar.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:4px;flex-wrap:wrap;";

    const playGroup = document.createElement("div");
    playGroup.style.cssText = "display:flex;gap:3px;align-items:center;";
    const playOrigBtn = makeBtn("▶ Вход", "Слушать исходный файл");
    const playS1Btn = makeBtn("▶ Spk 1", "Слушать готовый Spk 1");
    const playS2Btn = makeBtn("▶ Spk 2", "Слушать готовый Spk 2");
    const stopBtn = makeBtn("⏹", "Стоп");
    playGroup.append(playOrigBtn, playS1Btn, playS2Btn, stopBtn);

    const brushGroup = document.createElement("div");
    brushGroup.style.cssText = "display:flex;gap:3px;align-items:center;";
    const brushS1Btn = makeBtn("Spk 1", "Выделять мышкой зону Speaker 1", "#6e4214", "#ff9f43");
    const brushS2Btn = makeBtn("Spk 2", "Выделять мышкой зону Speaker 2", "#18467a", "#54a0ff");
    const brushMuteBtn = makeBtn("Тишина", "Выделять мышкой зону тишины (Mute)", "#2f3542", "#8395a7");
    brushGroup.append(brushS1Btn, brushS2Btn, brushMuteBtn);

    topBar.append(playGroup, brushGroup);

    const actionBar = document.createElement("div");
    actionBar.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:4px;flex-wrap:wrap;";

    const timeSpan = document.createElement("span");
    timeSpan.style.cssText = "font-family:monospace;font-size:10px;color:#a3be8c;";
    timeSpan.textContent = "0.00s / 0.00s";

    const actionBtns = document.createElement("div");
    actionBtns.style.cssText = "display:flex;gap:4px;";
    const cutBtn = makeBtn("✂ Отсечь", "Поставить границу по индикатору времени");
    const resetBtn = makeBtn("↺ Сброс", "Сбросить на авторазметку ИИ");
    const applyBtn = makeBtn("🔄 Обновить сплит", "Сформировать 2 дорожки по выбранным зонам", "#1e5631", "#2ecc71");
    actionBtns.append(cutBtn, resetBtn, applyBtn);
    actionBar.append(timeSpan, actionBtns);

    const canvas = document.createElement("canvas");
    canvas.height = 130;
    canvas.style.cssText = "width:100%;height:130px;background:#0b0e14;border-radius:4px;cursor:crosshair;display:block;";

    const hintBar = document.createElement("div");
    hintBar.style.cssText = "font-size:10px;color:#818a99;display:flex;justify-content:space-between;";
    hintBar.innerHTML = "<span>Протяните мышкой по волне — выделить зону | Тянуть край — ±0.01с</span><span>Клик по шкале — ползунок</span>";

    container.append(topBar, actionBar, canvas, hintBar);

    const audioEl = new Audio();
    audioEl.preload = "auto";
    let rafId = null;

    const state = {
        audioId: "",
        duration: 0,
        peaks: new Array(),
        segments: new Array(),
        urls: { orig: "", s1: "", s2: "" },
        activeBrush: 0,
        playheadTime: 0,
        cursorTime: 0,
        dragMode: null,
        dragEdge: null,
        paintStart: 0,
    };

    const updateBrushUI = () => {
        brushS1Btn.style.boxShadow = state.activeBrush === 0 ? "0 0 0 2px #ff9f43" : "none";
        brushS2Btn.style.boxShadow = state.activeBrush === 1 ? "0 0 0 2px #54a0ff" : "none";
        brushMuteBtn.style.boxShadow = state.activeBrush === -1 ? "0 0 0 2px #c8d6e5" : "none";
    };
    updateBrushUI();

    brushS1Btn.onclick = () => { state.activeBrush = 0; updateBrushUI(); };
    brushS2Btn.onclick = () => { state.activeBrush = 1; updateBrushUI(); };
    brushMuteBtn.onclick = () => { state.activeBrush = -1; updateBrushUI(); };

    const updateTimeLabel = () => {
        timeSpan.textContent = `${state.playheadTime.toFixed(2)}s / ${state.duration.toFixed(2)}s (Курсор: ${state.cursorTime.toFixed(2)}s)`;
    };
    const normalizeSegments = () => {
        if (!state.duration) return;
        state.segments.sort((a, b) => a.start - b.start);
        const clean = new Array();
        for (const s of state.segments) {
            const st = Math.max(0, Math.min(state.duration, Math.round(s.start * 100) / 100));
            const en = Math.max(0, Math.min(state.duration, Math.round(s.end * 100) / 100));
            if (en - st < 0.02) continue;
            if (clean.length > 0 && clean[clean.length - 1].speaker === s.speaker && Math.abs(clean[clean.length - 1].end - st) <= 0.02) {
                clean[clean.length - 1].end = en;
            } else {
                clean.push({ start: st, end: en, speaker: s.speaker });
            }
        }
        state.segments = clean;
        onUpdateCallback(state);
    };

    const paintRange = (tA, tB, speakerRole) => {
        const pStart = Math.round(Math.min(tA, tB) * 100) / 100;
        const pEnd = Math.round(Math.max(tA, tB) * 100) / 100;
        if (pEnd - pStart < 0.02) return;

        const next = new Array();
        for (const seg of state.segments) {
            if (seg.end <= pStart || seg.start >= pEnd) {
                next.push({ ...seg });
            } else {
                if (seg.start < pStart) next.push({ start: seg.start, end: pStart, speaker: seg.speaker });
                if (seg.end > pEnd) next.push({ start: pEnd, end: seg.end, speaker: seg.speaker });
            }
        }
        next.push({ start: pStart, end: pEnd, speaker: speakerRole });
        state.segments = next;
        normalizeSegments();
    };

    const draw = () => {
        const rect = canvas.getBoundingClientRect();
        const w = Math.max(220, Math.floor(rect.width || 380));
        if (canvas.width !== w) canvas.width = w;
        const h = canvas.height;
        const ctx = canvas.getContext("2d");

        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = "#0b0e14";
        ctx.fillRect(0, 0, w, h);

        if (!state.duration || !state.peaks.length) return;
        const timeToX = (t) => (t / state.duration) * w;

        ctx.fillStyle = "#191e28";
        ctx.fillRect(0, 0, w, 16);
        ctx.fillStyle = "#8892a4";
        ctx.font = "9px monospace";
        const stepSec = state.duration > 30 ? 5 : state.duration > 10 ? 2 : 1;
        for (let s = 0; s <= state.duration; s += stepSec) {
            const sx = timeToX(s);
            ctx.fillRect(sx, 11, 1, 5);
            if (sx < w - 22) ctx.fillText(`${s}s`, sx + 2, 10);
        }

        state.segments.forEach((seg) => {
            const x1 = timeToX(seg.start);
            const x2 = timeToX(seg.end);
            if (seg.speaker === 0) ctx.fillStyle = "rgba(255, 159, 67, 0.28)";
            else if (seg.speaker === 1) ctx.fillStyle = "rgba(84, 160, 255, 0.28)";
            else ctx.fillStyle = "rgba(131, 149, 167, 0.25)";
            ctx.fillRect(x1, 16, Math.max(1, x2 - x1), h - 16);
        });

        const barW = w / state.peaks.length;
        const midY = 16 + (h - 16) * 0.54;
        for (let i = 0; i < state.peaks.length; i++) {
            const t = (i / state.peaks.length) * state.duration;
            const seg = state.segments.find((s) => t >= s.start && t <= s.end);
            if (!seg || seg.speaker === -1) ctx.fillStyle = "#576574";
            else if (seg.speaker === 0) ctx.fillStyle = "#ff9f43";
            else ctx.fillStyle = "#54a0ff";

            const amp = Math.max(1.5, state.peaks[i] * ((h - 16) * 0.42));
            ctx.fillRect(i * barW, midY - amp, Math.max(1, barW - 0.5), amp * 2);
        }

        ctx.font = "bold 10px sans-serif";
        state.segments.forEach((seg) => {
            const x1 = timeToX(seg.start);
            const x2 = timeToX(seg.end);
            ctx.fillStyle = "#1dd1a1";
            ctx.fillRect(x1 - 1, 16, 2, h - 16);
            ctx.fillStyle = "#ff6b6b";
            ctx.fillRect(x2 - 1, 16, 2, h - 16);

            const lbl = seg.speaker === 0 ? "Spk 1" : seg.speaker === 1 ? "Spk 2" : "Тишина";
            if (x2 - x1 > 30) {
                ctx.fillStyle = "#ffffff";
                ctx.fillText(lbl, x1 + 4, 28);
            }
        });

        const px = timeToX(Math.max(0, Math.min(state.duration, state.playheadTime)));
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(px - 1, 0, 2, h);
        ctx.beginPath();
        ctx.moveTo(px - 5, 0);
        ctx.lineTo(px + 5, 0);
        ctx.lineTo(px, 7);
        ctx.closePath();
        ctx.fill();
    };
    const getMousePos = (e) => {
        const rect = canvas.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        return { t: Math.round(ratio * state.duration * 100) / 100, y: e.clientY - rect.top };
    };

    const findEdge = (t) => {
        const tol = Math.max(0.07, state.duration * 0.01);
        for (let i = 0; i < state.segments.length; i++) {
            if (Math.abs(t - state.segments[i].start) <= tol) return { idx: i, edge: "start" };
            if (Math.abs(t - state.segments[i].end) <= tol) return { idx: i, edge: "end" };
        }
        return null;
    };

    const playTrack = async (key) => {
        const url = state.urls[key];
        if (!url) {
            timeSpan.textContent = "Сначала нажмите Queue для генерации звука";
            return;
        }
        try {
            audioEl.pause();
            cancelAnimationFrame(rafId);
            audioEl.src = url;
            audioEl.load();
            if (state.playheadTime >= state.duration - 0.05) state.playheadTime = 0;
            audioEl.currentTime = state.playheadTime;
            await audioEl.play();

            const tick = () => {
                if (!audioEl.paused && !audioEl.ended) {
                    state.playheadTime = Math.round(audioEl.currentTime * 100) / 100;
                    updateTimeLabel();
                    draw();
                    rafId = requestAnimationFrame(tick);
                }
            };
            rafId = requestAnimationFrame(tick);
        } catch (err) {
            timeSpan.textContent = "Ошибка плеера: " + err.message;
        }
    };

    audioEl.onended = () => {
        cancelAnimationFrame(rafId);
        state.playheadTime = state.duration;
        updateTimeLabel();
        draw();
    };

    playOrigBtn.onclick = () => playTrack("orig");
    playS1Btn.onclick = () => playTrack("s1");
    playS2Btn.onclick = () => playTrack("s2");
    stopBtn.onclick = () => { audioEl.pause(); cancelAnimationFrame(rafId); };

    cutBtn.onclick = () => {
        if (!state.duration) return;
        const t = state.playheadTime;
        const idx = state.segments.findIndex((s) => t > s.start + 0.03 && t < s.end - 0.03);
        if (idx !== -1) {
            const orig = state.segments[idx];
            state.segments.splice(idx, 1, { start: orig.start, end: t, speaker: orig.speaker }, { start: t, end: orig.end, speaker: orig.speaker });
            normalizeSegments();
            draw();
        }
    };

    resetBtn.onclick = () => {
        state.segments = new Array();
        onUpdateCallback(state);
        onTriggerSplitCallback();
    };

    applyBtn.onclick = () => {
        onUpdateCallback(state);
        onTriggerSplitCallback();
    };

    canvas.addEventListener("mousedown", (e) => {
        if (!state.duration) return;
        const { t, y } = getMousePos(e);
        if (y <= 16) {
            state.playheadTime = t;
            if (!audioEl.paused) audioEl.currentTime = t;
            state.dragMode = "playhead";
            updateTimeLabel();
            draw();
            return;
        }
        const hit = findEdge(t);
        if (hit) {
            state.dragMode = "edge";
            state.dragEdge = hit;
            return;
        }
        state.dragMode = "paint";
        state.paintStart = t;
    });

    canvas.addEventListener("mousemove", (e) => {
        if (!state.duration) return;
        const { t, y } = getMousePos(e);
        state.cursorTime = t;

        if (state.dragMode === "playhead") {
            state.playheadTime = t;
            if (!audioEl.paused) audioEl.currentTime = t;
        } else if (state.dragMode === "edge" && state.dragEdge) {
            const { idx, edge } = state.dragEdge;
            const seg = state.segments[idx];
            if (edge === "start") {
                const minT = idx > 0 ? state.segments[idx - 1].start + 0.02 : 0;
                seg.start = Math.round(Math.max(minT, Math.min(seg.end - 0.02, t)) * 100) / 100;
                if (idx > 0 && state.segments[idx - 1].end > seg.start) state.segments[idx - 1].end = seg.start;
            } else {
                const maxT = idx + 1 < state.segments.length ? state.segments[idx + 1].end - 0.02 : state.duration;
                seg.end = Math.round(Math.max(seg.start + 0.02, Math.min(maxT, t)) * 100) / 100;
                if (idx + 1 < state.segments.length && state.segments[idx + 1].start < seg.end) state.segments[idx + 1].start = seg.end;
            }
            onUpdateCallback(state);
        } else {
            canvas.style.cursor = y <= 16 || findEdge(t) ? "ew-resize" : "crosshair";
        }
        updateTimeLabel();
        draw();
    });

    window.addEventListener("mouseup", (e) => {
        if (state.dragMode === "paint") {
            const { t } = getMousePos(e);
            if (Math.abs(t - state.paintStart) >= 0.03) {
                paintRange(state.paintStart, t, state.activeBrush);
            } else {
                const idx = state.segments.findIndex((s) => t >= s.start && t <= s.end);
                if (idx !== -1) {
                    state.segments[idx].speaker = state.activeBrush;
                    normalizeSegments();
                }
            }
            draw();
        }
        state.dragMode = null;
        state.dragEdge = null;
    });

    return {
        element: container,
        setData(payload, urls) {
            state.audioId = payload.audio_id || "";
            state.duration = payload.duration || 0;
            state.peaks = payload.peaks || new Array();
            state.segments = (payload.segments || new Array()).map((s) => ({ ...s }));
            state.urls = urls;
            state.playheadTime = 0;
            updateTimeLabel();
            requestAnimationFrame(draw);
        },
        redraw: draw,
    };
}
