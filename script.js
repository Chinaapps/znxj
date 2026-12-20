/* ==========================================================
   3D AR 特效相机 — 逻辑（v3.0 伪 3D / 2D 贴图版）
   - 摄像头画面 + 所有特效都画在同一张 2D Canvas 上
   - 饰品是带高光/阴影的 2D 贴图，用旋转/斜切/缩放模拟立体
   - 新增 Sigma 脸：整脸行缩放（大下颌）+ 眼睛压扁 + 眉毛扭转
   - 依赖只在选到需要人脸的特效时才加载
   ========================================================== */
'use strict';

(function () {
    /* =============== 配置 =============== */
    const CFX = {
        detectIntervalMin: 66,
        detectIntervalMax: 320,
        detectWidth: 360,
        scoreThreshold: 0.4,
        lostGrace: 800,
        smooth: 0.5,
        dprCap: 2,
    };

    const FX_SPRITE = ['catEars', 'crown', 'glasses', 'particles'];
    const FX_NEEDS_FACE = ['sigma', 'mosaic', 'blur'].concat(FX_SPRITE);
    const FX_NAMES = {
        none: '原画', sigma: 'Sigma 脸', mosaic: '马赛克挡脸', blur: '柔焦挡脸',
        catEars: '猫耳', crown: '皇冠', glasses: '酷镜', particles: 'AR 粒子',
    };

    // 国内可用的镜像排在前面：npmmirror 最快，gcore/unpkg 兜底；cdn.jsdelivr 在国内常被限速
    const CDN = {
        tf: [
            'https://registry.npmmirror.com/@tensorflow/tfjs/4.11.0/files/dist/tf.min.js',
            'https://gcore.jsdelivr.net/npm/@tensorflow/tfjs@4.11.0/dist/tf.min.js',
            'https://unpkg.com/@tensorflow/tfjs@4.11.0/dist/tf.min.js',
        ],
        faceApi: [
            'https://unpkg.com/@vladmandic/face-api@1.7.12/dist/face-api.js',
            'https://gcore.jsdelivr.net/npm/@vladmandic/face-api@1.7.12/dist/face-api.js',
            'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.12/dist/face-api.js',
        ],
        model: [
            'https://unpkg.com/@vladmandic/face-api@1.7.12/model',
            'https://gcore.jsdelivr.net/npm/@vladmandic/face-api@1.7.12/model',
        ],
    };

    /* =============== DOM =============== */
    const $ = (id) => document.getElementById(id);
    const stage = $('stage');
    const video = $('video');
    const layer = $('layer');
    const ctx = layer.getContext('2d');
    const badge = $('badge');
    const hudTip = $('hudTip');
    const cover = $('cover');
    const coverTitle = $('coverTitle');
    const coverDesc = $('coverDesc');
    const progressBar = $('progressBar');
    const errorCover = $('errorCover');
    const errorTitle = $('errorTitle');
    const errorDesc = $('errorDesc');
    const toastEl = $('toast');
    const flashEl = $('flash');
    const chips = Array.from(document.querySelectorAll('.chip'));
    const previewModal = $('previewModal');
    const previewImg = $('previewImg');
    const helpModal = $('helpModal');

    /* =============== 状态 =============== */
    const view = { cw: 1, ch: 1, pxW: 1, pxH: 1, dpr: 1 };
    const cameraMap = { scale: 1, ox: 0, oy: 0, vw: 1, vh: 1 };

    let currentFx = 'none';
    let mirror = true;
    let facing = 'user';
    let stream = null;
    let videoReady = false;
    let switching = false;

    let rafId = 0;
    let lastNow = performance.now();
    let paused = false;

    // 追踪
    let modelsReady = false;
    let faceapi = null;
    let detectorOptions = null;
    let detectCanvas = null;
    let detectCtx = null;
    let detecting = false;
    let lastDetectAt = 0;
    let detectInterval = CFX.detectIntervalMin;
    let rawTrack = null;
    let soft = null;
    let lastDetectionCost = 0;
    let modelsLoading = null;
    let detectAttempts = 0;
    let detectHits = 0;
    let detectSlow = 0;
    let preferCpu = false;
    let detectTimer = 0;
    let sigmaCost = 0;

    // 离屏画布（复用，避免每帧新建）
    const bufSnap = document.createElement('canvas');
    const bufPatch = document.createElement('canvas');
    const bufMask = document.createElement('canvas');
    const scratch = document.createElement('canvas');
    const partPool = {};

    const glowCache = {};

    // 拍照
    let shotCanvas = null;
    let shotBlob = null;

    /* =============== 小工具 =============== */
    const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
    const lerp = (a, b, t) => a + (b - a) * t;

    function setBadge(state, text) {
        if (badge.dataset.state === state && badge.dataset.label === text) return;
        badge.dataset.state = state;
        badge.dataset.label = text;
        badge.querySelector('span').textContent = text;
    }

    let tipTimer = 0;
    function tip(text, ms = 2600) {
        hudTip.textContent = text;
        hudTip.classList.add('show');
        clearTimeout(tipTimer);
        tipTimer = setTimeout(() => hudTip.classList.remove('show'), ms);
    }

    let toastTimer = 0;
    function toast(text, ms = 2400) {
        toastEl.textContent = text;
        toastEl.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
    }

    function setProgress(pct, title, desc) {
        progressBar.style.width = clamp(pct, 6, 100) + '%';
        if (title) coverTitle.textContent = title;
        if (desc) coverDesc.textContent = desc;
    }

    /* =============== 动态加载脚本 =============== */
    const scriptCache = new Map();

    function injectScript(src, timeoutMs) {
        return new Promise((resolve, reject) => {
            const el = document.createElement('script');
            el.src = src;
            el.async = true;
            let done = false;
            // 卡住的 CDN 不能一直等，超时就换下一个源
            const timer = setTimeout(() => {
                if (done) return;
                done = true;
                el.remove();
                reject(new Error('脚本加载超时: ' + src));
            }, timeoutMs || 15000);
            el.onload = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(src);
            };
            el.onerror = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                el.remove();
                reject(new Error('脚本加载失败: ' + src));
            };
            document.head.appendChild(el);
        });
    }

    function loadScript(urls, key) {
        if (scriptCache.has(key)) return scriptCache.get(key);
        const task = (async () => {
            let lastErr = null;
            for (const url of urls) {
                try {
                    await injectScript(url);
                    return url;
                } catch (err) {
                    lastErr = err;
                }
            }
            throw lastErr || new Error('脚本加载失败');
        })();
        scriptCache.set(key, task);
        task.catch(() => scriptCache.delete(key));
        return task;
    }

    /* =============== 尺寸 =============== */
    function resize() {
        const rect = stage.getBoundingClientRect();
        view.cw = Math.max(1, Math.round(rect.width));
        view.ch = Math.max(1, Math.round(rect.height));
        view.dpr = Math.min(window.devicePixelRatio || 1, CFX.dprCap);
        view.pxW = Math.round(view.cw * view.dpr);
        view.pxH = Math.round(view.ch * view.dpr);

        if (layer.width !== view.pxW || layer.height !== view.pxH) {
            layer.width = view.pxW;
            layer.height = view.pxH;
        }
        soft = null;
    }

    /* =============== 摄像头 =============== */
    function stopStream() {
        if (stream) {
            stream.getTracks().forEach((t) => t.stop());
            stream = null;
        }
        if (video.srcObject) video.srcObject = null;
        videoReady = false;
    }

    function explainCameraError(err) {
        const name = (err && err.name) || '';
        if (name === 'NotAllowedError' || name === 'SecurityError') {
            return ['摄像头权限被拒绝', '请在浏览器地址栏的权限设置里允许摄像头后重试'];
        }
        if (name === 'NotFoundError' || name === 'OverconstrainedError') {
            return ['没有找到可用的摄像头', '当前设备没有摄像头，或已被其他程序占用'];
        }
        if (name === 'NotReadableError') {
            return ['摄像头被占用', '请关闭其他正在使用摄像头的应用后重试'];
        }
        return ['无法访问摄像头', (err && err.message) || '请允许摄像头权限，并通过 HTTPS 访问'];
    }

    function showError(title, desc) {
        hideCover();
        errorTitle.textContent = title;
        errorDesc.textContent = desc;
        errorCover.hidden = false;
        setBadge('bad', '摄像头未连接');
    }

    function hideCover() {
        if (!cover.hidden && !cover.classList.contains('is-hidden')) {
            cover.classList.add('is-hidden');
            setTimeout(() => { cover.hidden = true; }, 420);
        }
    }

    async function startCamera(mode) {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            showError('当前环境不支持摄像头', '请通过 HTTPS 或 localhost 打开本页面');
            return false;
        }
        stopStream();
        facing = mode;
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: {
                    facingMode: mode === 'user' ? 'user' : { exact: 'environment' },
                    width: { ideal: 1280 },
                    height: { ideal: 960 },
                    frameRate: { ideal: 30, max: 30 },
                },
            });
        } catch (err) {
            if (mode !== 'user') {
                try {
                    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
                } catch (err2) {
                    showError(...explainCameraError(err2));
                    return false;
                }
            } else {
                showError(...explainCameraError(err));
                return false;
            }
        }

        video.srcObject = stream;

        return await new Promise((resolve) => {
            const onReady = () => {
                video.removeEventListener('loadedmetadata', onReady);
                const p = video.play();
                if (p && p.catch) p.catch(() => { });
                videoReady = true;
                mirror = facing === 'user';
                syncMirrorBtn();
                errorCover.hidden = true;
                hideCover();
                resize();
                setBadge('ready', '就绪');
                resolve(true);
            };
            if (video.readyState >= 1 && video.videoWidth) onReady();
            else video.addEventListener('loadedmetadata', onReady, { once: true });
            setTimeout(() => {
                if (!videoReady && video.videoWidth) onReady();
            }, 1200);
        });
    }

    /* =============== 依赖：face-api =============== */
    function ensureFace() {
        if (modelsReady) return Promise.resolve();
        if (modelsLoading) return modelsLoading;

        modelsLoading = (async () => {
            setBadge('warn', '加载追踪模型');
            toast('首次使用需加载人脸模型，约 2-5 秒…', 4000);

            await loadScript(CDN.tf, 'tfjs');
            await loadScript(CDN.faceApi, 'faceapi');
            faceapi = window.faceapi;
            if (!faceapi) throw new Error('face-api 未就绪');

            const tf = faceapi.tf;
            const withTimeout = (p, ms, label) => Promise.race([
                p,
                new Promise((_, rej) => setTimeout(() => rej(new Error(label || 'timeout')), ms)),
            ]);

            // 后端探测：只 setBackend('webgl') 不够，部分环境会「假成功」但算子跑不动
            if (/[?&]cpu=1/.test(location.search)) preferCpu = true;
            let usingGpu = false;
            try {
                if (preferCpu) throw new Error('forced cpu');
                usingGpu = await withTimeout(tf.setBackend('webgl'), 5000, 'webgl-init');
                if (usingGpu) {
                    await withTimeout(tf.ready(), 4000, 'webgl-ready');
                    // 真正跑一次卷积：有些环境 WebGL「假可用」，检测会永久卡住
                    const out = await withTimeout((async () => {
                        const x = tf.tensor4d([1, 2, 3, 4], [1, 2, 2, 1]);
                        const k = tf.tensor4d([1], [1, 1, 1, 1]);
                        const y = tf.conv2d(x, k, 1, 'same');
                        const data = await y.data();
                        x.dispose(); k.dispose(); y.dispose();
                        return data;
                    })(), 6000, 'webgl-conv');
                    usingGpu = Math.abs(out[3] - 4) < 1e-3;
                }
            } catch (err) {
                usingGpu = false;
            }
            if (!usingGpu) {
                await tf.setBackend('cpu').catch(() => { });
                await withTimeout(tf.ready(), 8000, 'cpu-ready').catch(() => { });
                console.info('[tf] 使用 CPU 后端');
            }

            let lastErr = null;
            let ok = false;
            for (const base of CDN.model) {
                try {
                    // 关键点用完整版（精度更高，眉毛/眼睛更准），失败再退 tiny
                    await withTimeout(Promise.all([
                        faceapi.nets.tinyFaceDetector.loadFromUri(base),
                        (async () => {
                            try {
                                await withTimeout(faceapi.nets.faceLandmark68Net.loadFromUri(base), 25000, 'landmark');
                            } catch (err) {
                                await withTimeout(faceapi.nets.faceLandmark68TinyNet.loadFromUri(base), 25000, 'landmark-tiny');
                            }
                        })(),
                    ]), 30000, 'models');
                    ok = true;
                    break;
                } catch (err) {
                    lastErr = err;
                }
            }
            if (!ok) throw lastErr || new Error('模型加载失败');

            const inputSize = Math.min(view.cw, view.ch) < 380 ? 256 : 320;
            detectorOptions = new faceapi.TinyFaceDetectorOptions({
                inputSize,
                scoreThreshold: CFX.scoreThreshold,
            });

            detectCanvas = document.createElement('canvas');
            detectCtx = detectCanvas.getContext('2d');

            modelsReady = true;
            setBadge('ready', '就绪');
        })().catch((err) => {
            modelsLoading = null;
            modelsReady = false;
            setBadge('warn', '模型加载失败');
            throw err;
        });

        return modelsLoading;
    }

    /* =============== 特效切换 =============== */
    function updateChips() {
        chips.forEach((chip) => {
            const on = chip.dataset.fx === currentFx;
            chip.classList.toggle('active', on);
            chip.setAttribute('aria-selected', on ? 'true' : 'false');
            if (on) chip.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
        });
    }

    let fxToken = 0;
    async function setFx(name) {
        if (!(name in FX_NAMES)) return;
        if (name === currentFx) return;
        const token = ++fxToken;
        currentFx = name;
        updateChips();
        soft = null;
        rawTrack = null;

        if (name === 'none') {
            setBadge('ready', '就绪');
            tip('已切回原画');
            return;
        }

        tip('已切换：' + FX_NAMES[name]);
        try {
            await ensureFace();
            if (token !== fxToken) return;
        } catch (err) {
            if (token !== fxToken) return;
            console.warn('[fx] 依赖加载失败', err);
            toast('追踪依赖加载失败，请检查网络后重试', 3200);
            currentFx = 'none';
            updateChips();
            setBadge('warn', '依赖不可用');
        }
    }

    /* =============== 坐标映射 =============== */
    function projectPoint(nx, ny) {
        let x = cameraMap.ox + nx * cameraMap.vw * cameraMap.scale;
        const y = cameraMap.oy + ny * cameraMap.vh * cameraMap.scale;
        if (mirror) x = view.cw - x;
        return { x, y };
    }

    function projectBox(b) {
        const p1 = projectPoint(b.x, b.y);
        const p2 = projectPoint(b.x + b.w, b.y + b.h);
        return {
            x: Math.min(p1.x, p2.x),
            y: Math.min(p1.y, p2.y),
            w: Math.abs(p2.x - p1.x),
            h: Math.abs(p2.y - p1.y),
        };
    }

    function unprojectRect(x, y, w, h) {
        let x0 = x;
        let x1 = x + w;
        if (mirror) {
            const n0 = view.cw - x1;
            const n1 = view.cw - x0;
            x0 = n0;
            x1 = n1;
        }
        const s = cameraMap.scale;
        let vx = (x0 - cameraMap.ox) / s;
        let vy = (y - cameraMap.oy) / s;
        let vw = (x1 - x0) / s;
        let vh = h / s;
        vx = clamp(vx, 0, cameraMap.vw);
        vy = clamp(vy, 0, cameraMap.vh);
        vw = clamp(vw, 1, cameraMap.vw - vx);
        vh = clamp(vh, 1, cameraMap.vh - vy);
        return { x: vx, y: vy, w: vw, h: vh };
    }

    /* =============== 人脸检测 =============== */
    function maybeDetect(now) {
        if (!modelsReady || detecting || !videoReady || paused) return;
        if (!FX_NEEDS_FACE.includes(currentFx)) return;
        if (now - lastDetectAt < detectInterval) return;
        if (video.readyState < 2 || !video.videoWidth) return;

        detecting = true;
        detectAttempts++;
        const started = performance.now();
        const gen = detectAttempts;
        clearTimeout(detectTimer);
        // 看门狗：单次推理超过 9s 视为卡死，连续两次就把 WebGL 换掉重新加载
        detectTimer = setTimeout(() => {
            if (gen !== detectAttempts) return;
            detecting = false;
            lastDetectAt = performance.now();
            detectSlow++;
            if (detectSlow >= 2 && faceapi && faceapi.tf.getBackend() !== 'cpu') {
                preferCpu = true;
                modelsReady = false;
                modelsLoading = null;
                detectSlow = 0;
                faceapi.tf.setBackend('cpu')
                    .then(() => faceapi.tf.ready())
                    .then(() => ensureFace())
                    .catch(() => { });
            }
        }, 9000);

        const vw = video.videoWidth;
        const vh = video.videoHeight;
        const dw = CFX.detectWidth;
        const dh = Math.max(1, Math.round((dw * vh) / vw));
        if (detectCanvas.width !== dw || detectCanvas.height !== dh) {
            detectCanvas.width = dw;
            detectCanvas.height = dh;
        }
        detectCtx.drawImage(video, 0, 0, dw, dh);

        faceapi
            .detectSingleFace(detectCanvas, detectorOptions)
            .withFaceLandmarks()
            .then((res) => {
                if (!res) return;
                detectHits++;
                const box = res.detection.box;
                const next = {
                    box: {
                        x: box.x / dw,
                        y: box.y / dh,
                        w: box.width / dw,
                        h: box.height / dh,
                    },
                    pts: res.landmarks.positions.map((p) => ({ x: p.x / dw, y: p.y / dh })),
                    at: performance.now(),
                };
                // 异常跳变（换人 / 误检）丢弃这一帧，避免画面猛地抖一下
                if (rawTrack && cameraMap.vw) {
                    const prevW = rawTrack.box.w * cameraMap.vw * cameraMap.scale;
                    const dist = Math.hypot(next.box.x - rawTrack.box.x, next.box.y - rawTrack.box.y)
                        * cameraMap.vw * cameraMap.scale;
                    if (dist > Math.max(140, prevW * 1.6)) return;
                }
                rawTrack = next;
            })
            .catch((err) => {
                if (!err || !/aborted/i.test(err.message || '')) console.warn('[detect]', err && err.message);
            })
            .finally(() => {
                if (gen !== detectAttempts) return;
                clearTimeout(detectTimer);
                detecting = false;
                detectSlow = 0;
                lastDetectAt = performance.now();
                lastDetectionCost = lastDetectAt - started;
                if (lastDetectionCost > 55) detectInterval = clamp(detectInterval + 30, CFX.detectIntervalMin, CFX.detectIntervalMax);
                else if (lastDetectionCost < 26) detectInterval = clamp(detectInterval - 10, CFX.detectIntervalMin, CFX.detectIntervalMax);
            });
    }

    /* =============== 追踪平滑（自适应 + 轻度前瞻） =============== */
    function updateTracking(dt) {
        // 推理越慢，允许的「没新结果」时间就越长，否则低端机会不停闪断
        const grace = Math.max(CFX.lostGrace, lastDetectionCost + detectInterval + 400);
        const fresh = rawTrack && performance.now() - rawTrack.at < grace;
        if (!fresh) {
            if (soft) {
                soft = null;
                if (currentFx !== 'none') setBadge('warn', '未检测到人脸');
            }
            return;
        }

        const target = {
            box: projectBox(rawTrack.box),
            pts: rawTrack.pts.map((p) => projectPoint(p.x, p.y)),
        };

        if (!soft || soft.pts.length !== target.pts.length) {
            soft = target;
        } else {
            const base = 1 - Math.pow(1 - CFX.smooth, clamp(dt, 1, 50) / 16.67);
            const faceW = Math.hypot(target.pts[16].x - target.pts[0].x, target.pts[16].y - target.pts[0].y) || 100;

            // 动得越快越跟手，静止时更稳；再往前多看一点抵消延迟
            for (let i = 0; i < soft.pts.length; i++) {
                const from = soft.pts[i];
                const to = target.pts[i];
                const dx = to.x - from.x;
                const dy = to.y - from.y;
                const dist = Math.hypot(dx, dy);
                const a = clamp(base + (dist / faceW) * 0.7, base, 0.94);
                from.x += dx * a * 1.1;
                from.y += dy * a * 1.1;
            }
            ['x', 'y', 'w', 'h'].forEach((k) => {
                soft.box[k] = lerp(soft.box[k], target.box[k], Math.min(0.95, base * 1.15));
            });
        }

        if (currentFx !== 'none') setBadge('tracking', '追踪中');
    }

    /* =============== 通用绘制工具 =============== */
    function roundRect(c, x, y, w, h, r) {
        const rr = Math.min(r, w / 2, h / 2);
        c.beginPath();
        c.moveTo(x + rr, y);
        c.arcTo(x + w, y, x + w, y + h, rr);
        c.arcTo(x + w, y + h, x, y + h, rr);
        c.arcTo(x, y + h, x, y, rr);
        c.arcTo(x, y, x + w, y, rr);
        c.closePath();
    }

    function centroid(pts, from, to) {
        let x = 0;
        let y = 0;
        for (let i = from; i <= to; i++) {
            x += pts[i].x;
            y += pts[i].y;
        }
        const n = to - from + 1;
        return { x: x / n, y: y / n };
    }

    function boundsOf(pts, from, to) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (let i = from; i <= to; i++) {
            minX = Math.min(minX, pts[i].x);
            maxX = Math.max(maxX, pts[i].x);
            minY = Math.min(minY, pts[i].y);
            maxY = Math.max(maxY, pts[i].y);
        }
        return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    }

    // 面部几何（屏幕像素）
    function faceInfo() {
        const pts = soft.pts;
        const box = soft.box;
        const le = centroid(pts, 36, 41);
        const re = centroid(pts, 42, 47);
        const a = le.x <= re.x ? le : re;
        const b = le.x <= re.x ? re : le;
        const midX = (le.x + re.x) / 2;
        const midY = (le.y + re.y) / 2;
        const faceW = Math.max(24, Math.hypot(pts[16].x - pts[0].x, pts[16].y - pts[0].y));
        const roll = Math.atan2(b.y - a.y, b.x - a.x);
        const eyeDist = Math.max(12, Math.hypot(re.x - le.x, re.y - le.y));
        const yaw = clamp((pts[30].x - (box.x + box.w / 2)) / (box.w * 0.16), -1, 1);
        return { pts, box, le, re, midX, midY, faceW, roll, yaw, eyeDist };
    }

    /* =============== 视频帧 =============== */
    function drawVideo() {
        if (!videoReady || video.readyState < 2) return;
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        if (!vw || !vh) return;

        cameraMap.vw = vw;
        cameraMap.vh = vh;
        const scale = Math.max(view.cw / vw, view.ch / vh);
        cameraMap.scale = scale;
        cameraMap.ox = (view.cw - vw * scale) / 2;
        cameraMap.oy = (view.ch - vh * scale) / 2;

        ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
        ctx.clearRect(0, 0, view.cw, view.ch);
        ctx.save();
        if (mirror) {
            ctx.translate(view.cw, 0);
            ctx.scale(-1, 1);
        }
        ctx.drawImage(video, cameraMap.ox, cameraMap.oy, vw * scale, vh * scale);
        ctx.restore();
        ctx.imageSmoothingEnabled = true;
    }

    /* =============== 2D 隐私特效 =============== */
    function drawPrivacyFx() {
        if (!soft) return;
        const b = soft.box;
        const padX = b.w * 0.06;
        const padY = b.h * 0.09;
        const x0 = Math.max(0, b.x - padX);
        const y0 = Math.max(0, b.y - padY);
        const x1 = Math.min(view.cw, b.x + b.w + padX);
        const y1 = Math.min(view.ch, b.y + b.h + padY);
        const w = x1 - x0;
        const h = y1 - y0;
        if (w < 8 || h < 8) return;

        const src = unprojectRect(x0, y0, w, h);
        const isBlur = currentFx === 'blur';
        const cols = isBlur ? 22 : 15;
        const sw = cols;
        const sh = Math.max(2, Math.round((cols * h) / w));

        if (scratch.width !== sw || scratch.height !== sh) {
            scratch.width = sw;
            scratch.height = sh;
        }
        const sctx = scratch.getContext('2d');
        sctx.imageSmoothingEnabled = true;
        sctx.clearRect(0, 0, sw, sh);
        sctx.drawImage(video, src.x, src.y, src.w, src.h, 0, 0, sw, sh);

        ctx.save();
        roundRect(ctx, x0, y0, w, h, Math.min(w, h) * 0.22);
        ctx.clip();
        ctx.imageSmoothingEnabled = isBlur;
        ctx.drawImage(scratch, 0, 0, sw, sh, x0, y0, w, h);
        ctx.imageSmoothingEnabled = true;
        ctx.restore();
    }

    /* ==========================================================
       Sigma 脸：整行重映射（方下颌 + 长下巴）+ 眼睛压扁 + 眉毛一挑一压
       ========================================================== */
    function sigmaScale(tf) {
        // tf: 0 = 检测框顶部（额头），1 = 下巴；>1 进入脖子
        const K = [
            [0.00, 1.00], [0.32, 0.99], [0.46, 1.03], [0.58, 1.13],
            [0.70, 1.28], [0.80, 1.37], [0.90, 1.33], [1.00, 1.18],
        ];
        if (tf <= 0) return 1;
        if (tf > 1) return lerp(1.18, 1, clamp((tf - 1) / 0.25, 0, 1));
        for (let i = 0; i < K.length - 1; i++) {
            const t0 = K[i][0];
            const t1 = K[i + 1][0];
            if (tf <= t1) return lerp(K[i][1], K[i + 1][1], (tf - t0) / (t1 - t0 || 1));
        }
        return 1.18;
    }

    function sigmaGrow(tf) {
        // 下巴往下长一点，σ 脸才够方
        if (tf <= 0.62) return 1;
        if (tf <= 1) return 1 + (tf - 0.62) * 0.58;
        return lerp(1.22, 1, clamp((tf - 1) / 0.25, 0, 1));
    }

    // 像素级平滑形变：在 1/2 分辨率上做位移场采样，位移在 x 方向连续，
    // 不会有贴图接缝/折痕，最后放大回原尺寸（自带柔化）
    const bufHalf = document.createElement('canvas');
    const bufHalfOut = document.createElement('canvas');

    function sigmaWarp(dst, src, snapW, snapH, faceLeftS, faceTopS, faceWS, faceHS) {
        const SC = 0.5;
        const W = Math.max(8, Math.round(snapW * SC));
        const H = Math.max(8, Math.round(snapH * SC));
        if (bufHalf.width !== W || bufHalf.height !== H) {
            bufHalf.width = W;
            bufHalf.height = H;
            bufHalfOut.width = W;
            bufHalfOut.height = H;
        }
        const hctx = bufHalf.getContext('2d', { willReadFrequently: true });
        hctx.clearRect(0, 0, W, H);
        hctx.imageSmoothingEnabled = true;
        hctx.imageSmoothingQuality = 'high';
        hctx.drawImage(src, 0, 0, snapW, snapH, 0, 0, W, H);

        const tA = performance.now();
        const srcData = hctx.getImageData(0, 0, W, H).data;
        const octx = bufHalfOut.getContext('2d');
        if (!imgOut || imgOut.width !== W || imgOut.height !== H) imgOut = octx.createImageData(W, H);
        const out = imgOut;
        const o = out.data;
        const tB = performance.now();

        const cx = (faceLeftS + faceWS / 2) * SC;
        const top = faceTopS * SC;
        const hw = (faceWS / 2) * SC;
        const hh = faceHS * SC;
        const fade = hw * 0.62;     // 横向淡出带，落在头发上
        const padW = snapW * SC;

        // 纵向：源行 → 目标行的累积映射，再求逆，得到「目标行取哪一行」
        const grow = new Float32Array(H);
        let sum = 0;
        for (let y = 0; y < H; y++) {
            grow[y] = sigmaGrow((y - top) / hh);
            sum += grow[y];
        }
        const ky = H / sum;
        const cum = new Float32Array(H + 1);
        for (let y = 0; y < H; y++) cum[y + 1] = cum[y] + grow[y] * ky;
        const srcRow = new Float32Array(H);
        let p = 0;
        for (let y = 0; y < H; y++) {
            const target = y + 0.5;
            while (p < H - 1 && cum[p + 1] <= target) p++;
            const span = cum[p + 1] - cum[p] || 1;
            srcRow[y] = p + Math.min(0.999, (target - cum[p]) / span);
        }

        for (let y = 0; y < H; y++) {
            const tf = (y - top) / hh;
            const scol = sigmaScale(tf);
            const syF = Math.min(H - 1, Math.max(0, srcRow[y]));
            const sy = syF | 0;
            const row0 = sy * W * 4;
            const oRow = y * W * 4;

            // 不变形的行直接整行拷贝（额头、头发），省掉逐像素采样
            if (Math.abs(scol - 1) < 0.004 && Math.abs(syF - y) < 0.75) {
                o.set(srcData.subarray(row0, row0 + W * 4), oRow);
                continue;
            }

            for (let x = 0; x < W; x++) {
                const u = x - cx;
                const au = u < 0 ? -u : u;
                let k = 1;
                if (au <= hw) k = scol;
                else if (au <= hw + fade) {
                    const t = (au - hw) / fade;
                    const e = 1 - (t * t * (3 - 2 * t));
                    k = 1 + (scol - 1) * e;
                }
                let sx = (cx + u / k) | 0;
                if (sx < 0) sx = 0;
                else if (sx >= W) sx = W - 1;
                const i0 = row0 + sx * 4;
                const j = oRow + x * 4;
                o[j] = srcData[i0];
                o[j + 1] = srcData[i0 + 1];
                o[j + 2] = srcData[i0 + 2];
                o[j + 3] = 255;
            }
        }
        const tC = performance.now();
        octx.putImageData(out, 0, 0);
        const tD = performance.now();
        dst.imageSmoothingEnabled = true;
        dst.imageSmoothingQuality = 'high';
        dst.drawImage(bufHalfOut, 0, 0, W, H, 0, 0, snapW, snapH);
        if (window.__arProf) {
            window.__arProf.push([+(tB - tA).toFixed(1), +(tC - tB).toFixed(1), +(tD - tC).toFixed(1), +(performance.now() - tD).toFixed(1)]);
        }
    }
    let imgOut = null;

    function ensureBuf(cv, w, h) {
        const W = Math.max(1, Math.round(w));
        const H = Math.max(1, Math.round(h));
        if (cv.width !== W || cv.height !== H) {
            cv.width = W;
            cv.height = H;
        }
    }

    // 取一块源区域，旋转/缩放后画到目标 ctx，并用软边遮罩羽化边缘
    // erase = true 时先在同一遮罩范围内挖掉底图，避免「原眼睛 + 压扁眼睛」叠影
    function drawSoftPatch(dst, box, drawFn, feather, erase) {
        const w = Math.round(box.w);
        const h = Math.round(box.h);
        if (w < 6 || h < 6) return;
        const key = w + 'x' + h;
        let item = partPool[key];
        if (!item) {
            if (Object.keys(partPool).length > 16) {
                Object.keys(partPool).forEach((kk) => delete partPool[kk]);
            }
            const cv = document.createElement('canvas');
            cv.width = w;
            cv.height = h;
            item = { canvas: cv, ctx: cv.getContext('2d') };
            partPool[key] = item;
        }
        const c = item.ctx;
        c.setTransform(1, 0, 0, 1, 0, 0);
        c.clearRect(0, 0, w, h);
        drawFn(c, w, h);

        // 椭圆羽化：在单位圆空间里做渐变，保证椭圆边界处 alpha 正好为 0
        c.save();
        c.globalCompositeOperation = 'destination-in';
        c.translate(w / 2, h / 2);
        c.scale(w / 2, h / 2);
        const n = 0.55 + (feather || 0.26) * 0.8;
        const gg = c.createRadialGradient(0, 0, n * 0.55, 0, 0, 1);
        gg.addColorStop(0, 'rgba(255,255,255,1)');
        gg.addColorStop(0.7, 'rgba(255,255,255,0.92)');
        gg.addColorStop(1, 'rgba(255,255,255,0)');
        c.fillStyle = gg;
        c.beginPath();
        c.arc(0, 0, 1, 0, Math.PI * 2);
        c.fill();
        c.restore();

        if (erase) {
            dst.save();
            dst.globalCompositeOperation = 'destination-out';
            dst.drawImage(item.canvas, 0, 0, w, h, box.x, box.y, box.w, box.h);
            dst.restore();
        }
        dst.drawImage(item.canvas, 0, 0, w, h, box.x, box.y, box.w, box.h);
    }

    function drawSigma() {
        if (!soft) return;
        const t0 = performance.now();
        const f = faceInfo();
        const dpr = view.dpr;
        const b = f.box;

        // 形变区域：横向给外扩留位置，纵向带上脖子
        const padX = b.w * 0.32;
        const padTop = b.h * 0.12;
        const padBottom = b.h * 0.32;
        let regionX = Math.max(0, b.x - padX);
        let regionY = Math.max(0, b.y - padTop);
        let regionW = Math.min(view.cw, b.x + b.w + padX) - regionX;
        let regionH = Math.min(view.ch, b.y + b.h + padBottom) - regionY;

        const snapW = Math.round(regionW * dpr);
        const snapH = Math.round(regionH * dpr);
        if (snapW < 16 || snapH < 16) return;

        ensureBuf(bufSnap, snapW, snapH);
        const sctx = bufSnap.getContext('2d');
        sctx.setTransform(1, 0, 0, 1, 0, 0);
        sctx.clearRect(0, 0, snapW, snapH);
        sctx.drawImage(layer, regionX * dpr, regionY * dpr, snapW, snapH, 0, 0, snapW, snapH);

        const toSX = (cssX) => (cssX - regionX) * dpr;
        const toSY = (cssY) => (cssY - regionY) * dpr;
        const faceLeftS = toSX(b.x);
        const faceTopS = toSY(b.y);
        const faceWS = b.w * dpr;
        const faceHS = b.h * dpr;

        ensureBuf(bufPatch, snapW, snapH);
        const pctx = bufPatch.getContext('2d');
        pctx.setTransform(1, 0, 0, 1, 0, 0);
        pctx.clearRect(0, 0, snapW, snapH);

        // 1) 方下颌 + 长下巴
        sigmaWarp(pctx, bufSnap, snapW, snapH, faceLeftS, faceTopS, faceWS, faceHS);

        // 2) 眼睛压扁
        const SQUASH = 1.45;   // 眼睛压扁倍率
        [[36, 41], [42, 47]].forEach(([from, to]) => {
            const eb = boundsOf(f.pts, from, to);
            const cx = eb.x + eb.w / 2;
            const cy = eb.y + eb.h / 2;
            const rw = eb.w * 1.7;
            const rh = eb.h * 2.0;
            const srcH = rh * SQUASH;
            drawSoftPatch(
                pctx,
                { x: toSX(cx - rw / 2), y: toSY(cy - rh / 2), w: rw * dpr, h: rh * dpr },
                (c, w, h) => {
                    // 取样上下更高的范围再压回原框：整块不透明覆盖，不会留洞
                    c.drawImage(bufSnap,
                        toSX(cx - rw / 2), toSY(cy - srcH / 2), rw * dpr, srcH * dpr,
                        0, 0, w, h);
                },
                0.2
            );
        });

        // 3) 眉毛：屏幕左侧外端上挑、右侧外端下压（σ 表情）
        const browL = centroid(f.pts, 17, 21);
        const browR = centroid(f.pts, 22, 26);
        // [眉毛中心, 垂直位移, 旋转角]
        const pairs = browL.x <= browR.x
            ? [[browL, -0.036, 0.055], [browR, 0.03, -0.05]]
            : [[browR, -0.036, 0.055], [browL, 0.03, -0.05]];
        pairs.forEach(([p, dy, angle]) => {
            const rw = f.faceW * 0.42;
            const rh = f.faceW * 0.17;
            const shift = dy * f.faceW;
            const px = clamp(p.x, b.x + rw * 0.5, b.x + b.w - rw * 0.5);
            drawSoftPatch(
                pctx,
                { x: toSX(px - rw / 2), y: toSY(p.y + shift - rh / 2), w: rw * dpr, h: rh * dpr },
                (c, w, h) => {
                    // 取原位置的眉毛，旋转后放大 1.15 倍盖满整个框（避免露角）
                    c.save();
                    c.translate(w / 2, h / 2);
                    c.rotate(angle);
                    c.scale(1.1, 1.1);
                    c.drawImage(bufSnap,
                        toSX(px - rw / 2), toSY(p.y - rh / 2), rw * dpr, rh * dpr,
                        -w / 2, -h / 2, w, h);
                    c.restore();
                },
                0.62
            );
        });

        // 4) 贴回画面
        ctx.drawImage(bufPatch, 0, 0, snapW, snapH, regionX, regionY, regionW, regionH);
        sigmaCost = sigmaCost * 0.9 + (performance.now() - t0) * 0.1;
    }

    /* ==========================================================
       伪 3D 饰品：2D 绘制 + 渐变高光，用旋转/斜切模拟立体
       本地坐标：人脸宽 = 100，y 向下为正
       ========================================================== */
    function withSprite(f, anchorX, anchorY, fn) {
        const s = f.faceW / 100;
        ctx.save();
        ctx.translate(anchorX, anchorY);
        ctx.rotate(f.roll);
        ctx.transform(1, 0, -f.yaw * 0.22, 1, 0, 0);   // 斜切模拟转头
        ctx.scale(s, s);
        fn(ctx, f);
        ctx.restore();
    }

    function drawCatEars(f, now) {
        const anchorY = f.midY - f.faceW * 0.47;
        withSprite(f, f.midX, anchorY, (c) => {
            const bob = Math.sin(now * 0.002) * 1.2;

            // 投影
            c.save();
            const sg = c.createRadialGradient(0, 6 + bob, 2, 0, 6 + bob, 52);
            sg.addColorStop(0, 'rgba(0,0,0,0.22)');
            sg.addColorStop(1, 'rgba(0,0,0,0)');
            c.fillStyle = sg;
            c.beginPath();
            c.ellipse(0, 8 + bob, 50, 12, 0, 0, Math.PI * 2);
            c.fill();
            c.restore();

            [-1, 1].forEach((side) => {
                c.save();
                c.translate(side * 21, 2 + bob);
                c.rotate(side * 0.26);

                const g = c.createLinearGradient(0, -34, 0, 6);
                g.addColorStop(0, '#ffa8cb');
                g.addColorStop(0.55, '#ff6fae');
                g.addColorStop(1, '#e23a76');
                c.fillStyle = g;
                c.beginPath();
                c.moveTo(-15, 0);
                c.quadraticCurveTo(-13, -22, -2.5, -34);
                c.quadraticCurveTo(9, -22, 15, 0);
                c.quadraticCurveTo(0, 7, -15, 0);
                c.closePath();
                c.fill();
                c.strokeStyle = 'rgba(255,255,255,0.35)';
                c.lineWidth = 1.1;
                c.stroke();

                const ig = c.createLinearGradient(0, -22, 0, 2);
                ig.addColorStop(0, 'rgba(255,228,238,0.95)');
                ig.addColorStop(1, 'rgba(255,168,200,0.92)');
                c.fillStyle = ig;
                c.beginPath();
                c.moveTo(-9, -1);
                c.quadraticCurveTo(-8, -15, -1.5, -24);
                c.quadraticCurveTo(5, -15, 9, -1);
                c.quadraticCurveTo(0, 3, -9, -1);
                c.closePath();
                c.fill();
                c.restore();
            });
        });
    }

    function drawCrown(f, now) {
        const anchorY = f.midY - f.faceW * 0.5 + Math.sin(now * 0.0022) * 1.6;
        withSprite(f, f.midX, anchorY, (c) => {
            const halo = c.createRadialGradient(0, -4, 6, 0, -4, 50);
            halo.addColorStop(0, 'rgba(255,214,102,0.32)');
            halo.addColorStop(1, 'rgba(255,214,102,0)');
            c.fillStyle = halo;
            c.beginPath();
            c.ellipse(0, -4, 50, 38, 0, 0, Math.PI * 2);
            c.fill();

            // 冠圈
            const bandG = c.createLinearGradient(0, -16, 0, 8);
            bandG.addColorStop(0, '#fff3b8');
            bandG.addColorStop(0.45, '#ffd34d');
            bandG.addColorStop(1, '#c8871a');
            c.strokeStyle = bandG;
            c.lineWidth = 7;
            c.beginPath();
            c.ellipse(0, -4, 27, 10, 0, 0.1 * Math.PI, 0.9 * Math.PI, false);
            c.stroke();

            // 五根尖角
            for (let i = -2; i <= 2; i++) {
                const x = i * 12.5;
                const baseY = -6 - Math.sqrt(Math.max(0, 1 - Math.pow(i * 12.5 / 27, 2))) * 8;
                const hh = i === 0 ? 26 : (Math.abs(i) === 2 ? 16 : 21);
                const g2 = c.createLinearGradient(x - 6, baseY - hh, x + 6, baseY);
                g2.addColorStop(0, '#fff6c4');
                g2.addColorStop(0.5, '#ffd14a');
                g2.addColorStop(1, '#c9871a');
                c.fillStyle = g2;
                c.beginPath();
                c.moveTo(x - 6.5, baseY + 2);
                c.lineTo(x, baseY - hh);
                c.lineTo(x + 6.5, baseY + 2);
                c.closePath();
                c.fill();

                if (i !== 0) {
                    c.fillStyle = i % 2 === 0 ? '#ff3f6e' : '#57d2ff';
                    c.beginPath();
                    c.arc(x, baseY + 5, 2.6, 0, Math.PI * 2);
                    c.fill();
                    c.fillStyle = 'rgba(255,255,255,0.8)';
                    c.beginPath();
                    c.arc(x - 0.8, baseY + 4.2, 0.9, 0, Math.PI * 2);
                    c.fill();
                }
            }

            c.fillStyle = '#ff3f6e';
            c.beginPath();
            c.arc(0, -2, 3.6, 0, Math.PI * 2);
            c.fill();
            c.fillStyle = 'rgba(255,255,255,0.85)';
            c.beginPath();
            c.arc(-1.1, -3, 1.2, 0, Math.PI * 2);
            c.fill();
        });
    }

    function drawGlasses(f) {
        withSprite(f, f.midX, f.midY - f.box.h * 0.015, (c) => {
            const squash = 1 - Math.abs(f.yaw) * 0.12;
            [-19.2, 19.2].forEach((x) => {
                c.save();
                c.translate(x + f.yaw * 1.2, 0);
                c.scale(squash, 1);

                c.beginPath();
                roundRect(c, -13.6, -8.6, 27.2, 17.2, 8.2);
                const frameG = c.createLinearGradient(0, -8, 0, 8);
                frameG.addColorStop(0, '#54648a');
                frameG.addColorStop(0.5, '#11151f');
                frameG.addColorStop(1, '#2c3648');
                c.strokeStyle = frameG;
                c.lineWidth = 2.6;
                c.stroke();

                c.save();
                c.clip();
                const lensG = c.createLinearGradient(-14, -9, 14, 9);
                lensG.addColorStop(0, 'rgba(120,190,255,0.42)');
                lensG.addColorStop(0.5, 'rgba(28,46,74,0.28)');
                lensG.addColorStop(1, 'rgba(160,120,255,0.36)');
                c.fillStyle = lensG;
                c.fillRect(-14, -9, 28, 18);
                c.globalAlpha = 0.3;
                c.fillStyle = '#ffffff';
                c.beginPath();
                c.moveTo(-10, 7);
                c.lineTo(1, -8);
                c.lineTo(5, -8);
                c.lineTo(-6, 7);
                c.closePath();
                c.fill();
                c.restore();

                c.beginPath();
                c.moveTo(-10, -8.2);
                c.quadraticCurveTo(0, -10, 10, -8.2);
                c.strokeStyle = 'rgba(255,255,255,0.5)';
                c.lineWidth = 0.9;
                c.stroke();
                c.restore();
            });

            c.strokeStyle = '#1a2130';
            c.lineWidth = 2.2;
            c.beginPath();
            c.moveTo(-6.4, -2);
            c.quadraticCurveTo(0, -3.8, 6.4, -2);
            c.stroke();

            c.strokeStyle = 'rgba(18,24,36,0.9)';
            c.lineWidth = 1.8;
            c.beginPath();
            c.moveTo(-32, -2);
            c.lineTo(-37, -4.5);
            c.moveTo(32, -2);
            c.lineTo(37, -4.5);
            c.stroke();
        });
    }

    function glowSprite(i) {
        if (glowCache[i]) return glowCache[i];
        const palette = ['255,120,190', '150,120,255', '90,225,255', '255,220,140'];
        const rgb = palette[i % palette.length];
        const s = 48;
        const cv = document.createElement('canvas');
        cv.width = s;
        cv.height = s;
        const c = cv.getContext('2d');
        const g = c.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
        g.addColorStop(0, 'rgba(' + rgb + ',1)');
        g.addColorStop(0.35, 'rgba(' + rgb + ',0.5)');
        g.addColorStop(1, 'rgba(' + rgb + ',0)');
        c.fillStyle = g;
        c.fillRect(0, 0, s, s);
        glowCache[i] = cv;
        return cv;
    }

    let particleSeeds = null;
    function drawParticles(f, now) {
        const s = f.faceW / 100;
        if (!particleSeeds) {
            particleSeeds = [];
            for (let i = 0; i < 60; i++) {
                const a = Math.random() * Math.PI * 2;
                const r = 30 + Math.pow(Math.random(), 0.7) * 58;
                particleSeeds.push({
                    x: Math.cos(a) * r,
                    y: Math.sin(a) * r * 1.15,
                    ph: Math.random() * Math.PI * 2,
                    sp: 0.5 + Math.random() * 0.9,
                    size: 7 + Math.random() * 11,
                    ci: (Math.random() * 4) | 0,
                });
            }
        }
        const t = now * 0.001;
        ctx.save();
        ctx.translate(f.midX, f.midY);
        ctx.rotate(f.roll * 0.4);
        ctx.globalCompositeOperation = 'lighter';
        for (const p of particleSeeds) {
            const px = (p.x + Math.sin(t * p.sp + p.ph) * 7) * s;
            const py = (p.y + Math.sin(t * p.sp * 1.3 + p.ph * 1.7) * 9) * s;
            const size = p.size * s * (0.8 + Math.sin(t * p.sp * 2 + p.ph) * 0.2);
            ctx.globalAlpha = 0.5 + Math.sin(t * p.sp * 2 + p.ph) * 0.3;
            ctx.drawImage(glowSprite(p.ci), px - size / 2, py - size / 2, size, size);
        }
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        ctx.restore();
    }

    function drawSprites(now) {
        if (!soft || soft.pts.length < 68) return;
        const f = faceInfo();
        if (currentFx === 'catEars') drawCatEars(f, now);
        else if (currentFx === 'crown') drawCrown(f, now);
        else if (currentFx === 'glasses') drawGlasses(f);
        else if (currentFx === 'particles') drawParticles(f, now);
    }

    /* =============== 主循环 =============== */
    function frame(now) {
        rafId = requestAnimationFrame(frame);
        if (paused) {
            lastNow = now;
            return;
        }
        const dt = Math.min(80, now - lastNow);
        lastNow = now;

        drawVideo();
        updateTracking(dt);

        if (videoReady && soft) {
            if (currentFx === 'sigma') drawSigma();
            else if (currentFx === 'mosaic' || currentFx === 'blur') drawPrivacyFx();
            else if (FX_SPRITE.includes(currentFx)) drawSprites(now);
        }
        maybeDetect(now);
    }

    /* =============== 拍照 =============== */
    function flash() {
        flashEl.classList.add('show');
        setTimeout(() => flashEl.classList.remove('show'), 120);
    }

    function capture() {
        if (!videoReady) {
            toast('摄像头还没准备好');
            return;
        }
        flash();
        const c = document.createElement('canvas');
        c.width = view.pxW;
        c.height = view.pxH;
        c.getContext('2d').drawImage(layer, 0, 0);

        shotCanvas = c;
        shotBlob = null;
        previewImg.src = c.toDataURL('image/jpeg', 0.92);
        previewModal.hidden = false;
        c.toBlob((blob) => { shotBlob = blob; }, 'image/jpeg', 0.92);
    }

    function saveShot() {
        if (!shotCanvas) return;
        const name = 'AR-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.jpg';
        const a = document.createElement('a');
        a.href = shotCanvas.toDataURL('image/jpeg', 0.92);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        toast('已保存到下载目录');
    }

    async function shareShot() {
        if (!shotBlob) {
            toast('图片还在生成…');
            return;
        }
        const file = new File([shotBlob], 'ar-photo.jpg', { type: 'image/jpeg' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
            try {
                await navigator.share({ files: [file], title: 'AR 特效相机' });
                return;
            } catch (err) {
                if (err && err.name === 'AbortError') return;
            }
        }
        saveShot();
    }

    /* =============== 交互 =============== */
    function syncMirrorBtn() {
        $('mirrorBtn').setAttribute('aria-pressed', mirror ? 'true' : 'false');
    }

    function bindUI() {
        chips.forEach((chip) => {
            chip.addEventListener('click', () => setFx(chip.dataset.fx));
        });

        $('shotBtn').addEventListener('click', capture);
        $('retryBtn').addEventListener('click', () => {
            errorCover.hidden = true;
            cover.hidden = false;
            cover.classList.remove('is-hidden');
            setProgress(10, '正在启动摄像头', '首次使用请允许摄像头权限');
            startCamera(facing);
        });

        $('switchBtn').addEventListener('click', async () => {
            if (switching || !videoReady) return;
            switching = true;
            $('switchBtn').disabled = true;
            const next = facing === 'user' ? 'environment' : 'user';
            await startCamera(next);
            switching = false;
            $('switchBtn').disabled = false;
            toast(next === 'user' ? '已切换到前置' : '已切换到后置');
        });

        $('mirrorBtn').addEventListener('click', () => {
            mirror = !mirror;
            syncMirrorBtn();
            toast(mirror ? '镜像已开启' : '镜像已关闭', 1400);
        });

        $('helpBtn').addEventListener('click', () => { helpModal.hidden = false; });
        $('closeHelp').addEventListener('click', () => { helpModal.hidden = true; });
        $('closePreview').addEventListener('click', () => { previewModal.hidden = true; });
        $('saveBtn').addEventListener('click', saveShot);
        $('saveBtn').addEventListener('contextmenu', (e) => {
            e.preventDefault();
            shareShot();
        });

        previewModal.addEventListener('click', (e) => {
            if (e.target === previewModal) previewModal.hidden = true;
        });
        helpModal.addEventListener('click', (e) => {
            if (e.target === helpModal) helpModal.hidden = true;
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                previewModal.hidden = true;
                helpModal.hidden = true;
                return;
            }
            const map = {
                '0': 'none', '1': 'sigma', '2': 'mosaic', '3': 'blur',
                '4': 'catEars', '5': 'crown', '6': 'glasses', '7': 'particles',
            };
            if (map[e.key]) {
                setFx(map[e.key]);
                return;
            }
            if (e.code === 'Space') {
                if (e.target && /^(BUTTON|INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
                e.preventDefault();
                capture();
            }
        });

        document.addEventListener('visibilitychange', () => {
            paused = document.hidden;
            if (!paused) lastNow = performance.now();
        });

        stage.addEventListener('click', () => {
            if (video.paused && videoReady) video.play().catch(() => { });
        });

        if ('ResizeObserver' in window) {
            const ro = new ResizeObserver(() => resize());
            ro.observe(stage);
        } else {
            window.addEventListener('resize', resize);
            window.addEventListener('orientationchange', () => setTimeout(resize, 250));
        }

        window.addEventListener('beforeunload', cleanup);
        window.addEventListener('pagehide', cleanup);
    }

    function cleanup() {
        cancelAnimationFrame(rafId);
        stopStream();
    }

    /* =============== 启动 =============== */
    if (location.search.indexOf('debug') >= 0) {
        window.__arDebug = () => JSON.parse(JSON.stringify({
            currentFx,
            modelsReady,
            view,
            cameraMap,
            rawTrack,
            soft,
            detecting,
            detectAttempts,
            detectHits,
            detectInterval,
            lastDetectionCost,
            sigmaCost,
            backend: faceapi && faceapi.tf ? faceapi.tf.getBackend() : null,
        }));
    }

    async function boot() {
        bindUI();
        resize();
        syncMirrorBtn();
        setProgress(12, '正在启动摄像头', '首次使用请允许摄像头权限');

        rafId = requestAnimationFrame(frame);

        const ok = await startCamera('user');
        if (ok) {
            setProgress(100);
            setBadge('ready', '就绪');
            tip('选择下方特效，AI 会自动追踪你的脸', 3600);
        }
    }

    boot();
})();
