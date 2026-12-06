import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

app.registerExtension({
    name: "basman45.SpeakerSplitterWaveform",
    async beforeRegisterNodeDef(nodeType, nodeData, app) {
        if (nodeData.name !== "SpeakerSplitterNode") return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated ? onNodeCreated.apply(this, arguments) : undefined;

            const segWidget = this.widgets?.find((w) => w.name === "segments_json");
            if (segWidget) {
                segWidget.type = "hidden";
                segWidget.computeSize = () => [0, -4];
            }

            const container = document.createElement("div");
            container.style.cssText =
                "display:flex;flex-direction:column;gap:6px;background:#16181d;border:1px solid #2e333d;border-radius:6px;padding:8px;margin-top:4px;user-select:none;font-family:sans-serif;font-size:11px;color:#d0d6e0;";

            const toolbar = document.createElement("div");
            toolbar.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:4px;flex-wrap:wrap;";

            const playGroup = document.createElement("div");
            playGroup.style.cssText = "display:flex;gap:3px;align-items:center;";

            const makeBtn = (label, title) => {
                const b = document.createElement("button");
                b.textContent = label;
                b.title = title;
                b.style.cssText =
                    "background:#262b36;color:#e6edf3;border:1px solid #3d4452;border-radius:4px;padding:2px 6px;cursor:pointer;font-size:10px;";
                b.onmouseenter = () => (b.style.background = "#343b4a");
                b.onmouseleave = () => (b.style.background = "#262b36");
                return b;
            };

            const playOrigBtn = makeBtn("▶ Вход", "Прослушать исходный диалог");
            const playS1Btn = makeBtn("▶ Spk 1", "Прослушать дорожку Speaker 1");
            const playS2Btn = makeBtn("▶ Spk 2", "Прослушать дорожку Speaker 2");
            const stopBtn = makeBtn("⏹", "Остановить воспроизведение");
            playGroup.append(playOrigBtn, playS1Btn, playS2Btn, stopBtn);

            const editGroup = document.createElement("div");
            editGroup.style.cssText = "display:flex;gap:4px;";
            const cutAtPlayheadBtn = makeBtn("✂ Отсечь по ползунку", "Поставить границу отсечения ровно в текущую позицию индикатора");
            const resetBtn = makeBtn("↺ Сброс ИИ", "Очистить ручные правки");
            editGroup.append(cutAtPlayheadBtn, resetBtn);

            toolbar.append(playGroup, editGroup);

            const timeBar = document.createElement("div");
            timeBar.style.cssText = "display:flex;justify-content:space-between;font-size:10px;color:#9da7b3;font-family:monospace;";
            const playTimeSpan = document.createElement("span");
            playTimeSpan.textContent = "Позиция: 0.00s / 0.00s";
            const cursorTimeSpan = document.createElement("span");
            cursorTimeSpan.textContent = "Курсор: 0.00s";
            timeBar.append(playTimeSpan, cursorTimeSpan);

            const canvas = document.createElement("canvas");
            canvas.height = 125;
            canvas.style.cssText = "width:100%;height:125px;background:#0d1015;border-radius:4px;cursor:crosshair;display:block;";

            const legend = document.createElement("div");
            legend.style.cssText = "display:flex;gap:10px;font-size:10px;color:#9da7b3;flex-wrap:wrap;";
            legend.innerHTML = `
                <span><b style="color:#ff9f43;">■</b> Spk 1</span>
                <span><b style="color:#54a0ff;">■</b> Spk 2</span>
                <span><b style="color:#576574;">■</b> Тишина</span>
                <span style="margin-left:auto;">Дв.клик — ползунок | Тянуть край — ±0.01с</span>
            `;

            container.append(toolbar, timeBar, canvas, legend);

            const audioEl = new Audio();
            let rafId = null;

            const state = {
                audioId: "",
                duration: 0,
                peaks: new Array(),
                segments: new Array(),
                urls: { orig: "", s1: "", s2: "" },
                activeSource: "",
                playheadTime: 0,
                dragTarget: null,
                cursorTime: 0,
            };

            const syncToWidget = () => {
                if (!segWidget) return;
                if (!state.audioId || !state.segments.length) {
                    segWidget.value = "";
                } else {
                    segWidget.value = JSON.stringify({
                        audio_id: state.audioId,
                        segments: state.segments,
                    });
                }
            };
            const updateTimeLabel = () => {
                playTimeSpan.textContent = `Позиция: ${state.playheadTime.toFixed(2)}s / ${state.duration.toFixed(2)}s`;
            };

            const draw = () => {
                const rect = canvas.getBoundingClientRect();
                const w = Math.max(200, Math.floor(rect.width || 360));
                if (canvas.width !== w) canvas.width = w;
                const h = canvas.height;
                const ctx = canvas.getContext("2d");

                ctx.clearRect(0, 0, w, h);
                ctx.fillStyle = "#0d1015";
                ctx.fillRect(0, 0, w, h);

                if (!state.duration || !state.peaks.length) return;

                const timeToX = (t) => (t / state.duration) * w;

                // Верхняя шкала времени (секунды)
                ctx.fillStyle = "#1c212b";
                ctx.fillRect(0, 0, w, 16);
                ctx.fillStyle = "#8b949e";
                ctx.font = "9px monospace";
                const stepSec = state.duration > 30 ? 5 : state.duration > 10 ? 2 : 1;
                for (let s = 0; s <= state.duration; s += stepSec) {
                    const sx = timeToX(s);
                    ctx.fillRect(sx, 11, 1, 5);
                    if (sx < w - 20) ctx.fillText(`${s}s`, sx + 2, 10);
                }

                // Фон сегментов
                state.segments.forEach((seg) => {
                    const x1 = timeToX(seg.start);
                    const x2 = timeToX(seg.end);
                    if (seg.speaker === 0) ctx.fillStyle = "rgba(255, 159, 67, 0.22)";
                    else if (seg.speaker === 1) ctx.fillStyle = "rgba(84, 160, 255, 0.22)";
                    else ctx.fillStyle = "rgba(87, 101, 116, 0.28)";
                    ctx.fillRect(x1, 16, Math.max(1, x2 - x1), h - 16);
                });

                // Осциллограмма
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

                // Маркеры границ сегментов
                ctx.font = "bold 10px sans-serif";
                state.segments.forEach((seg) => {
                    const x1 = timeToX(seg.start);
                    const x2 = timeToX(seg.end);

                    ctx.fillStyle = "#1dd1a1";
                    ctx.fillRect(x1 - 1, 16, 2, h - 16);
                    ctx.fillStyle = "#ff6b6b";
                    ctx.fillRect(x2 - 1, 16, 2, h - 16);

                    const label = seg.speaker === 0 ? "Spk 1" : seg.speaker === 1 ? "Spk 2" : "Mute";
                    if (x2 - x1 > 28) {
                        ctx.fillStyle = "#ffffff";
                        ctx.fillText(label, x1 + 4, 28);
                    }
                });

                // Индикатор проигрывания (белый бегущий ползунок с треугольником)
                const px = timeToX(Math.max(0, Math.min(state.duration, state.playheadTime)));
                ctx.fillStyle = "#ffffff";
                ctx.fillRect(px - 1, 0, 2, h);
                ctx.beginPath();
                ctx.moveTo(px - 5, 0);
                ctx.lineTo(px + 5, 0);
                ctx.lineTo(px, 7);
                ctx.closePath();
                ctx.fill();

                // Линия курсора
                if (state.cursorTime >= 0 && state.cursorTime <= state.duration) {
                    const cx = timeToX(state.cursorTime);
                    ctx.strokeStyle = "rgba(254, 202, 87, 0.45)";
                    ctx.beginPath();
                    ctx.moveTo(cx, 16);
                    ctx.lineTo(cx, h);
                    ctx.stroke();
                }
            };
            const getMousePos = (e) => {
                const rect = canvas.getBoundingClientRect();
                const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                const t = Math.round(ratio * state.duration * 100) / 100;
                const y = e.clientY - rect.top;
                return { t, y };
            };

            const findEdge = (t) => {
                const tol = Math.max(0.08, state.duration * 0.012);
                for (let i = 0; i < state.segments.length; i++) {
                    const s = state.segments[i];
                    if (Math.abs(t - s.start) <= tol) return { idx: i, edge: "start" };
                    if (Math.abs(t - s.end) <= tol) return { idx: i, edge: "end" };
                }
                return null;
            };

            const cutAtTime = (t) => {
                const idx = state.segments.findIndex((s) => t > s.start + 0.03 && t < s.end - 0.03);
                if (idx !== -1) {
                    const orig = state.segments[idx];
                    const left = { start: orig.start, end: t, speaker: orig.speaker };
                    const right = { start: t, end: orig.end, speaker: orig.speaker };
                    state.segments.splice(idx, 1, left, right);
                    syncToWidget();
                    draw();
                }
            };

            const startPlayback = (srcKey) => {
                const url = state.urls[srcKey];
                if (!url) return;
                if (state.activeSource !== srcKey || audioEl.src !== url) {
                    audioEl.src = url;
                    state.activeSource = srcKey;
                }
                if (state.playheadTime >= state.duration - 0.05) {
                    state.playheadTime = 0;
                }
                audioEl.currentTime = state.playheadTime;
                audioEl.play();

                const tick = () => {
                    if (!audioEl.paused && !audioEl.ended) {
                        state.playheadTime = Math.round(audioEl.currentTime * 100) / 100;
                        updateTimeLabel();
                        draw();
                        rafId = requestAnimationFrame(tick);
                    }
                };
                cancelAnimationFrame(rafId);
                rafId = requestAnimationFrame(tick);
            };

            audioEl.onended = () => {
                cancelAnimationFrame(rafId);
                state.playheadTime = state.duration;
                updateTimeLabel();
                draw();
            };

            playOrigBtn.onclick = () => startPlayback("orig");
            playS1Btn.onclick = () => startPlayback("s1");
            playS2Btn.onclick = () => startPlayback("s2");
            stopBtn.onclick = () => {
                audioEl.pause();
                cancelAnimationFrame(rafId);
            };

            cutAtPlayheadBtn.onclick = () => {
                if (!state.duration) return;
                cutAtTime(state.playheadTime);
                cursorTimeSpan.textContent = `Отсечено на ${state.playheadTime.toFixed(2)}s`;
            };

            resetBtn.onclick = () => {
                if (segWidget) segWidget.value = "";
                cursorTimeSpan.textContent = "Сброшено — нажмите Queue";
            };

            canvas.addEventListener("mousemove", (e) => {
                if (!state.duration) return;
                const { t, y } = getMousePos(e);
                state.cursorTime = t;

                if (state.dragTarget) {
                    if (state.dragTarget === "playhead") {
                        state.playheadTime = t;
                        if (!audioEl.paused) audioEl.currentTime = t;
                        updateTimeLabel();
                    } else {
                        const { idx, edge } = state.dragTarget;
                        const seg = state.segments[idx];
                        if (edge === "start") {
                            const minT = idx > 0 ? state.segments[idx - 1].start + 0.02 : 0;
                            const maxT = seg.end - 0.02;
                            seg.start = Math.round(Math.max(minT, Math.min(maxT, t)) * 100) / 100;
                            if (idx > 0 && state.segments[idx - 1].end > seg.start) {
                                state.segments[idx - 1].end = seg.start;
                            }
                        } else {
                            const minT = seg.start + 0.02;
                            const maxT = idx + 1 < state.segments.length ? state.segments[idx + 1].end - 0.02 : state.duration;
                            seg.end = Math.round(Math.max(minT, Math.min(maxT, t)) * 100) / 100;
                            if (idx + 1 < state.segments.length && state.segments[idx + 1].start < seg.end) {
                                state.segments[idx + 1].start = seg.end;
                            }
                        }
                        cursorTimeSpan.textContent = `Граница: ${t.toFixed(2)}s`;
                        syncToWidget();
                    }
                } else {
                    const hit = y > 16 ? findEdge(t) : null;
                    canvas.style.cursor = y <= 16 ? "ew-resize" : hit ? "ew-resize" : "pointer";
                    cursorTimeSpan.textContent = `Курсор: ${t.toFixed(2)}s`;
                }
                draw();
            });

            canvas.addEventListener("mousedown", (e) => {
                if (!state.duration) return;
                const { t, y } = getMousePos(e);

                // Клик по верхней шкале времени ставит и двигает ползунок воспроизведения
                if (y <= 16 || Math.abs(t - state.playheadTime) <= 0.08) {
                    state.playheadTime = t;
                    if (!audioEl.paused) audioEl.currentTime = t;
                    state.dragTarget = "playhead";
                    updateTimeLabel();
                    draw();
                    return;
                }

                const hit = findEdge(t);
                if (hit) {
                    state.dragTarget = hit;
                    return;
                }

                const idx = state.segments.findIndex((s) => t >= s.start && t <= s.end);
                if (idx !== -1) {
                    const cur = state.segments[idx].speaker;
                    state.segments[idx].speaker = cur === 0 ? 1 : cur === 1 ? -1 : 0;
                    syncToWidget();
                    draw();
                }
            });

            canvas.addEventListener("dblclick", (e) => {
                if (!state.duration) return;
                const { t } = getMousePos(e);
                state.playheadTime = t;
                if (!audioEl.paused) audioEl.currentTime = t;
                updateTimeLabel();
                draw();
            });

            window.addEventListener("mouseup", () => {
                state.dragTarget = null;
            });

            this.addDOMWidget("waveform_editor", "custom", container, {
                serialize: false,
            });

            const buildUrl = (info) => {
                if (!info || !info.filename) return "";
                const params = new URLSearchParams({
                    filename: info.filename,
                    subfolder: info.subfolder || "",
                    type: info.type || "temp",
                    t: Date.now().toString(),
                });
                return api.apiURL("/view?" + params.toString());
            };

            this.onExecuted = (message) => {
                const payload = message?.splitter_data?.at(0);
                if (!payload) return;
                state.audioId = payload.audio_id || "";
                state.duration = payload.duration || 0;
                state.peaks = payload.peaks || new Array();
                state.segments = (payload.segments || new Array()).map((s) => ({ ...s }));
                state.urls = {
                    orig: buildUrl(payload.audio_orig),
                    s1: buildUrl(payload.audio_s1),
                    s2: buildUrl(payload.audio_s2),
                };
                state.playheadTime = 0;
                syncToWidget();
                updateTimeLabel();
                requestAnimationFrame(draw);
            };

            setTimeout(draw, 100);
            return r;
        };
    },
});
