/* ==========================================================
   3D AR 特效相机 — 逻辑
   - 摄像头画面用 2D Canvas 绘制，人脸追踪用 face-api.js
   - 3D 饰品用 Three.js 正交相机按屏幕像素对齐
   - 依赖按需加载：不选特效就只加载摄像头
   ========================================================== */
'use strict';

(function () {
    /* =============== 配置 =============== */
    const CFX = {
        detectIntervalMin: 80,     // 两次推理的最小间隔（ms）
        detectIntervalMax: 420,
        detectWidth: 320,          // 推理输入宽度
        scoreThreshold: 0.42,
        lostGrace: 700,            // 丢脸后保留追踪结果的宽限（ms）
        smooth: 0.42,              // 追踪平滑系数（每 16.7ms）
        dprCap: 2,
    };

    const FX_2D = ['mosaic', 'blur'];
    const FX_3D = ['catEars', 'crown', 'glasses', 'particles'];
    const FX_NAMES = {
        none: '原画', mosaic: '马赛克挡脸', blur: '柔焦挡脸',
        catEars: '3D 猫耳', crown: '3D 皇冠', glasses: '3D 酷镜', particles: 'AR 粒子',
    };

    const CDN = {
        three: [
            'https://cdn.jsdelivr.net/npm/three@0.157.0/build/three.min.js',
            'https://unpkg.com/three@0.157.0/build/three.min.js',
        ],
        tf: [
            'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.11.0/dist/tf.min.js',
            'https://unpkg.com/@tensorflow/tfjs@4.11.0/dist/tf.min.js',
        ],
        faceApi: [
            'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.12/dist/face-api.js',
            'https://unpkg.com/@vladmandic/face-api@1.7.12/dist/face-api.js',
        ],
        model: [
            'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.12/model',
            'https://unpkg.com/@vladmandic/face-api@1.7.12/model',
        ],
    };

    /* =============== DOM =============== */
    const $ = (id) => document.getElementById(id);
    const stage = $('stage');
    const video = $('video');
    const layer2d = $('layer2d');
    const layer3d = $('layer3d');
    const ctx = layer2d.getContext('2d');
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
    const chipWrap = $('fxScroll');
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
    let useTinyLandmarks = true;
    let detectCanvas = null;
    let detectCtx = null;
    let detecting = false;
    let lastDetectAt = 0;
    let detectInterval = CFX.detectIntervalMin;
    let rawTrack = null;    // 归一化视频坐标
    let soft = null;        // 显示坐标（平滑后）
    let inflight = null;
    let lastDetectionCost = 0;

    // 3D
    let THREE = null;
    let renderer = null;
    let scene = null;
    let camera3d = null;
    const objects = {};
    let threeLoading = null;
    let faceLoading = null;
    let fxToken = 0;

    // 拍照
    let shotCanvas = null;
    let shotBlob = null;

    /* =============== 小工具 =============== */
    const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
    const lerp = (a, b, t) => a + (b - a) * t;

    // 依赖加载时保留一个可复用的临时 canvas，避免每帧 new
    const scratch = document.createElement('canvas');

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

    function injectScript(src) {
        return new Promise((resolve, reject) => {
            const el = document.createElement('script');
            el.src = src;
            el.async = true;
            el.onload = () => resolve(src);
            el.onerror = () => {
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

        if (layer2d.width !== view.pxW || layer2d.height !== view.pxH) {
            layer2d.width = view.pxW;
            layer2d.height = view.pxH;
        }

        if (renderer) {
            renderer.setPixelRatio(view.dpr);
            renderer.setSize(view.cw, view.ch, false);
            camera3d.left = -view.cw / 2;
            camera3d.right = view.cw / 2;
            camera3d.top = view.ch / 2;
            camera3d.bottom = -view.ch / 2;
            camera3d.updateProjectionMatrix();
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
            // 后置不支持时回退到默认摄像头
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
            // 兜底：某些浏览器 loadedmetadata 不触发
            setTimeout(() => {
                if (!videoReady && video.videoWidth) onReady();
            }, 1200);
        });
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

    /* =============== 依赖：Three.js =============== */
    function ensureThree() {
        if (renderer) return Promise.resolve();
        if (threeLoading) return threeLoading;
        threeLoading = (async () => {
            await loadScript(CDN.three, 'three');
            if (!window.THREE) throw new Error('THREE 未就绪');
            THREE = window.THREE;
            initThree();
            buildObjects();
            resize();
        })().catch((err) => {
            threeLoading = null;
            throw err;
        });
        return threeLoading;
    }

    function initThree() {
        renderer = new THREE.WebGLRenderer({
            canvas: layer3d,
            alpha: true,
            antialias: true,
            powerPreference: 'high-performance',
        });
        renderer.setPixelRatio(view.dpr);
        renderer.setClearColor(0x000000, 0);
        if ('outputColorSpace' in renderer) renderer.outputColorSpace = THREE.SRGBColorSpace;

        scene = new THREE.Scene();
        camera3d = new THREE.OrthographicCamera(-view.cw / 2, view.cw / 2, view.ch / 2, -view.ch / 2, 0.1, 200);
        camera3d.position.z = 40;

        scene.add(new THREE.AmbientLight(0xffffff, 1.15));
        const key = new THREE.DirectionalLight(0xffffff, 1.5);
        key.position.set(-0.35, 0.8, 1);
        scene.add(key);
        const rim = new THREE.DirectionalLight(0x8ea2ff, 0.9);
        rim.position.set(0.6, -0.5, 0.8);
        scene.add(rim);
        const warm = new THREE.DirectionalLight(0xffd2e6, 0.6);
        warm.position.set(0.8, 0.4, 0.6);
        scene.add(warm);
    }

    function buildObjects() {
        objects.catEars = buildCatEars();
        objects.crown = buildCrown();
        objects.glasses = buildGlasses();
        objects.particles = buildParticles();
        Object.values(objects).forEach((g) => {
            g.visible = false;
            g.rotation.order = 'ZYX';
            scene.add(g);
        });
    }

    // 尺寸以「人脸宽度 = 100 单位」为基准
    function buildCatEars() {
        const group = new THREE.Group();
        const outer = new THREE.MeshPhongMaterial({
            color: 0xff8fb4, shininess: 70, specular: 0x664455,
            emissive: 0x2a0d18, emissiveIntensity: 0.6,
        });
        const inner = new THREE.MeshPhongMaterial({
            color: 0xffc9dd, shininess: 40, emissive: 0x4a1a2c, emissiveIntensity: 0.6,
            depthTest: false, depthWrite: false,
        });
        const earGeo = new THREE.ConeGeometry(14, 30, 32);
        const innerGeo = new THREE.ConeGeometry(8, 18, 24);

        [-1, 1].forEach((side) => {
            const ear = new THREE.Mesh(earGeo, outer);
            ear.position.set(side * 23, 13, 0);
            ear.rotation.z = -side * 0.26;
            const hole = new THREE.Mesh(innerGeo, inner);
            hole.position.set(0, -2, 6);
            hole.renderOrder = 2;
            ear.add(hole);
            group.add(ear);
        });
        return group;
    }

    function buildCrown() {
        const group = new THREE.Group();
        const gold = new THREE.MeshPhongMaterial({
            color: 0xffcc33, shininess: 150, specular: 0xfff6cc,
            emissive: 0x3a2a00, emissiveIntensity: 0.45,
        });
        const gem = new THREE.MeshPhongMaterial({
            color: 0xff2f6a, shininess: 220, specular: 0xffffff,
            emissive: 0x5a0018, emissiveIntensity: 0.9,
        });

        const band = new THREE.Mesh(new THREE.TorusGeometry(26, 3.4, 16, 64), gold);
        band.rotation.x = -0.34;
        group.add(band);

        const spikeGeo = new THREE.ConeGeometry(5, 20, 24);
        const gemGeo = new THREE.SphereGeometry(3.2, 20, 16);
        [-20, -10, 0, 10, 20].forEach((x, i) => {
            const y = Math.sqrt(Math.max(0, 26 * 26 - x * x));
            const spike = new THREE.Mesh(spikeGeo, gold);
            spike.position.set(x, y + 8, 0);
            group.add(spike);
            const stone = new THREE.Mesh(gemGeo, gem);
            stone.position.set(x, y - 1, 4.5);
            group.add(stone);
            if (i % 2 === 0) {
                const small = new THREE.Mesh(new THREE.SphereGeometry(2.2, 16, 12), gem);
                small.position.set(x * 0.75, y * 0.72 + 3, 4.5);
                group.add(small);
            }
        });
        return group;
    }

    function buildGlasses() {
        const group = new THREE.Group();
        const frameMat = new THREE.MeshPhongMaterial({
            color: 0x14161f, shininess: 180, specular: 0x8899bb,
            emissive: 0x080a14, emissiveIntensity: 0.6,
        });
        const lensMat = new THREE.MeshPhongMaterial({
            color: 0x2b3a52, shininess: 220, specular: 0xbfe6ff,
            transparent: true, opacity: 0.34, depthWrite: false,
        });

        const rimGeo = new THREE.TorusGeometry(11.8, 1.8, 14, 48);
        const lensGeo = new THREE.CircleGeometry(10.8, 40);
        [-17.6, 17.6].forEach((x) => {
            const rim = new THREE.Mesh(rimGeo, frameMat);
            rim.position.set(x, 0, 0);
            group.add(rim);
            const lens = new THREE.Mesh(lensGeo, lensMat);
            lens.position.set(x, 0, 0.8);
            group.add(lens);
        });

        const bridge = new THREE.Mesh(new THREE.CylinderGeometry(1.5, 1.5, 11, 12), frameMat);
        bridge.rotation.z = Math.PI / 2;
        bridge.position.set(0, 1, 0);
        group.add(bridge);

        group.rotation.x = -0.12;
        return group;
    }

    // 圆形柔光贴图：让粒子是光点而不是方块
    function makeGlowTexture() {
        const c = document.createElement('canvas');
        c.width = 64;
        c.height = 64;
        const g = c.getContext('2d');
        const grd = g.createRadialGradient(32, 32, 0, 32, 32, 32);
        grd.addColorStop(0, 'rgba(255,255,255,1)');
        grd.addColorStop(0.3, 'rgba(255,255,255,0.72)');
        grd.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = grd;
        g.fillRect(0, 0, 64, 64);
        const tex = new THREE.CanvasTexture(c);
        tex.needsUpdate = true;
        return tex;
    }

    function buildParticles() {
        const group = new THREE.Group();
        const count = 90;
        const base = new Float32Array(count * 3);
        const phase = new Float32Array(count * 2);
        const colors = new Float32Array(count * 3);
        const palette = [
            [1.0, 0.30, 0.65],
            [0.49, 0.30, 1.0],
            [0.15, 0.90, 1.0],
            [1.0, 0.85, 0.45],
        ];
        for (let i = 0; i < count; i++) {
            const a = Math.random() * Math.PI * 2;
            const r = 26 + Math.pow(Math.random(), 0.7) * 62;
            base[i * 3] = Math.cos(a) * r;
            base[i * 3 + 1] = Math.sin(a) * r * 1.15;
            base[i * 3 + 2] = (Math.random() - 0.5) * 26;
            phase[i * 2] = Math.random() * Math.PI * 2;
            phase[i * 2 + 1] = 0.4 + Math.random() * 0.9;
            const c = palette[(Math.random() * palette.length) | 0];
            colors[i * 3] = c[0];
            colors[i * 3 + 1] = c[1];
            colors[i * 3 + 2] = c[2];
        }
        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.BufferAttribute(base.slice(), 3));
        geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        const mat = new THREE.PointsMaterial({
            size: 7,
            map: makeGlowTexture(),
            vertexColors: true,
            transparent: true,
            opacity: 0.95,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            sizeAttenuation: false,
        });
        const points = new THREE.Points(geom, mat);
        points.userData.base = base;
        points.userData.phase = phase;
        group.add(points);
        return group;
    }

    /* =============== 依赖：face-api.js =============== */
    function ensureFace() {
        if (modelsReady) return Promise.resolve();
        if (faceLoading) return faceLoading;

        faceLoading = (async () => {
            setBadge('warn', '加载追踪模型');
            toast('首次使用需加载人脸模型，约 2-5 秒…', 4000);

            await loadScript(CDN.tf, 'tfjs');
            await loadScript(CDN.faceApi, 'faceapi');
            faceapi = window.faceapi;
            if (!faceapi) throw new Error('face-api 未就绪');

            // WebGL 后端在部分设备/浏览器上初始化会失败甚至挂起：
            // 加超时兜底，失败就退回 CPU 后端，保证追踪功能仍然可用。
            const tf = faceapi.tf;
            let usingGpu = false;
            try {
                usingGpu = await Promise.race([
                    tf.setBackend('webgl'),
                    new Promise((res) => setTimeout(() => res(false), 4000)),
                ]);
            } catch (err) {
                usingGpu = false;
            }
            if (!usingGpu) {
                await tf.setBackend('cpu').catch(() => { });
                console.info('[tf] 使用 CPU 后端');
            }
            await Promise.race([tf.ready(), new Promise((res) => setTimeout(res, 4000))]);

            let lastErr = null;
            let ok = false;
            for (const base of CDN.model) {
                try {
                    // 两个模型并行下载；关键点优先用体积只有 1/4 的 tiny 版本
                    await Promise.all([
                        faceapi.nets.tinyFaceDetector.loadFromUri(base),
                        (async () => {
                            try {
                                await faceapi.nets.faceLandmark68TinyNet.loadFromUri(base);
                                useTinyLandmarks = true;
                            } catch (err) {
                                await faceapi.nets.faceLandmark68Net.loadFromUri(base);
                                useTinyLandmarks = false;
                            }
                        })(),
                    ]);
                    ok = true;
                    break;
                } catch (err) {
                    lastErr = err;
                }
            }
            if (!ok) throw lastErr || new Error('模型加载失败');

            const inputSize = Math.min(view.cw, view.ch) < 380 ? 224 : 320;
            detectorOptions = new faceapi.TinyFaceDetectorOptions({
                inputSize,
                scoreThreshold: CFX.scoreThreshold,
            });

            detectCanvas = document.createElement('canvas');
            detectCtx = detectCanvas.getContext('2d', { willReadFrequently: false });

            modelsReady = true;
            setBadge('ready', '就绪');
        })().catch((err) => {
            faceLoading = null;
            modelsReady = false;
            setBadge('warn', '模型加载失败');
            throw err;
        });

        return faceLoading;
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

    function needsFace() {
        return currentFx !== 'none';
    }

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
            if (FX_3D.includes(name)) {
                await ensureThree();
                if (token !== fxToken) return;
            }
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
    // 归一化视频坐标 -> 画布 CSS 像素（含镜像）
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

    // 画布像素矩形 -> 视频像素矩形（用于取原始像素做马赛克/模糊）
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
        if (!needsFace()) return;
        if (now - lastDetectAt < detectInterval) return;
        if (video.readyState < 2 || !video.videoWidth) return;

        detecting = true;
        const started = performance.now();

        const vw = video.videoWidth;
        const vh = video.videoHeight;
        const dw = CFX.detectWidth;
        const dh = Math.max(1, Math.round((dw * vh) / vw));
        if (detectCanvas.width !== dw || detectCanvas.height !== dh) {
            detectCanvas.width = dw;
            detectCanvas.height = dh;
        }
        detectCtx.drawImage(video, 0, 0, dw, dh);
        // 注意：face-api 返回的坐标是「输入画布」的像素坐标，
        // 必须用 dw/dh 归一化，用 video 原始尺寸会整体缩一半。
        const inputW = dw;
        const inputH = dh;

        inflight = faceapi
            .detectSingleFace(detectCanvas, detectorOptions)
            .withFaceLandmarks(useTinyLandmarks)
            .then((res) => {
                if (!res) return;
                const box = res.detection.box;
                rawTrack = {
                    box: {
                        x: box.x / inputW,
                        y: box.y / inputH,
                        w: box.width / inputW,
                        h: box.height / inputH,
                    },
                    pts: res.landmarks.positions.map((p) => ({ x: p.x / inputW, y: p.y / inputH })),
                    at: performance.now(),
                };
            })
            .catch((err) => {
                if (!err || !/aborted/i.test(err.message || '')) console.warn('[detect]', err && err.message);
            })
            .finally(() => {
                detecting = false;
                lastDetectAt = performance.now();
                lastDetectionCost = lastDetectAt - started;
                // 自适应间隔：慢就降频，快就提频
                if (lastDetectionCost > 55) detectInterval = clamp(detectInterval + 30, CFX.detectIntervalMin, CFX.detectIntervalMax);
                else if (lastDetectionCost < 26) detectInterval = clamp(detectInterval - 10, CFX.detectIntervalMin, CFX.detectIntervalMax);
                inflight = null;
            });
    }

    /* =============== 追踪平滑 =============== */
    function updateTracking(dt) {
        const fresh = rawTrack && performance.now() - rawTrack.at < CFX.lostGrace;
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
            const t = 1 - Math.pow(1 - CFX.smooth, clamp(dt, 1, 50) / 16.67);
            soft.box.x = lerp(soft.box.x, target.box.x, t);
            soft.box.y = lerp(soft.box.y, target.box.y, t);
            soft.box.w = lerp(soft.box.w, target.box.w, t);
            soft.box.h = lerp(soft.box.h, target.box.h, t);
            for (let i = 0; i < soft.pts.length; i++) {
                soft.pts[i].x = lerp(soft.pts[i].x, target.pts[i].x, t);
                soft.pts[i].y = lerp(soft.pts[i].y, target.pts[i].y, t);
            }
        }

        if (currentFx !== 'none') setBadge('tracking', '追踪中');
    }

    /* =============== 2D 隐私特效 =============== */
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

    function drawPrivacyFx() {
        if (!soft || !soft.box || !video.videoWidth) return;
        const b = soft.box;
        const padX = b.w * 0.06;
        const padY = b.h * 0.09;
        let x0 = Math.max(0, b.x - padX);
        let y0 = Math.max(0, b.y - padY);
        let x1 = Math.min(view.cw, b.x + b.w + padX);
        let y1 = Math.min(view.ch, b.y + b.h + padY);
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
        if (!isBlur) ctx.globalAlpha = 1;
        ctx.drawImage(scratch, 0, 0, sw, sh, x0, y0, w, h);
        ctx.imageSmoothingEnabled = true;
        ctx.restore();
    }

    /* =============== 3D 更新 =============== */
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

    function update3D(now) {
        if (!renderer) return;
        const name = currentFx;
        Object.keys(objects).forEach((k) => { objects[k].visible = false; });

        if (!FX_3D.includes(name) || !soft || soft.pts.length < 68) return;
        const g = objects[name];
        if (!g) return;

        const pts = soft.pts;
        const box = soft.box;
        const le = centroid(pts, 36, 41);
        const re = centroid(pts, 42, 47);
        const midX = (le.x + re.x) / 2;
        const midY = (le.y + re.y) / 2;
        const faceW = Math.max(24, Math.hypot(pts[16].x - pts[0].x, pts[16].y - pts[0].y));
        // 镜像后「模型里的右眼」会跑到画面左侧，必须先按屏幕左右重新排序，
        // 否则 atan2 会直接算出 ±180°，把饰品整个倒过来。
        const a = le.x <= re.x ? le : re;
        const b = le.x <= re.x ? re : le;
        const roll = Math.atan2(b.y - a.y, b.x - a.x);
        const nose = pts[30];
        const yaw = clamp((nose.x - (box.x + box.w / 2)) / (box.w * 0.16), -1, 1);
        const pitch = clamp((nose.y - midY) / (faceW * 0.5), -1, 1);

        g.visible = true;
        const s = faceW / 100;
        let anchorX = midX;
        let anchorY = midY;
        let z = 8;

        // 用「眼距」推算额头位置，比依赖检测框顶边更稳（脸被裁切时也不会跑偏）
        if (name === 'catEars') anchorY = midY - faceW * 0.47;
        if (name === 'crown') {
            anchorY = midY - faceW * 0.5 + Math.sin(now * 0.0022) * 1.6 * s;
        }
        if (name === 'glasses') {
            anchorY = midY + (box.h * 0.02);
            z = 9;
        }
        if (name === 'particles') {
            z = 7;
            animateParticles(g, now);
        }

        g.position.set(anchorX - view.cw / 2 + yaw * faceW * 0.06, view.ch / 2 - anchorY, z);
        g.scale.setScalar(s);
        g.rotation.set(-pitch * 0.22 - 0.05, yaw * 0.5, roll * (name === 'particles' ? 0.35 : 0.85));
    }

    function animateParticles(group, now) {
        const points = group.children[0];
        const base = points.userData.base;
        const phase = points.userData.phase;
        const arr = points.geometry.attributes.position.array;
        const t = now * 0.001;
        for (let i = 0; i < arr.length / 3; i++) {
            const ph = phase[i * 2];
            const sp = phase[i * 2 + 1];
            arr[i * 3] = base[i * 3] + Math.sin(t * sp + ph) * 7;
            arr[i * 3 + 1] = base[i * 3 + 1] + Math.sin(t * sp * 1.3 + ph * 1.7) * 9;
            arr[i * 3 + 2] = base[i * 3 + 2] + Math.cos(t * sp * 0.8 + ph) * 6;
        }
        points.geometry.attributes.position.needsUpdate = true;
        points.material.opacity = 0.72 + Math.sin(t * 2) * 0.12;
    }

    /* =============== 主循环 =============== */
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
    }

    function frame(now) {
        rafId = requestAnimationFrame(frame);
        if (paused) {
            lastNow = now;
            return;
        }
        const dt = Math.min(80, now - lastNow);
        lastNow = now;

        drawVideo();
        if (videoReady && FX_2D.includes(currentFx)) drawPrivacyFx();
        updateTracking(dt);
        update3D(now);

        if (renderer) {
            try {
                renderer.render(scene, camera3d);
            } catch (err) {
                console.warn('[three]', err);
            }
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
        const cx = c.getContext('2d');
        cx.drawImage(layer2d, 0, 0);
        if (renderer) {
            // preserveDrawingBuffer 关闭时，必须在同一任务内先渲染再取帧
            try {
                update3D(performance.now());
                renderer.render(scene, camera3d);
                cx.drawImage(layer3d, 0, 0, c.width, c.height);
            } catch (err) {
                console.warn('[capture]', err);
            }
        }

        shotCanvas = c;
        shotBlob = null;
        previewImg.src = c.toDataURL('image/jpeg', 0.92);
        previewModal.hidden = false;

        c.toBlob((blob) => { shotBlob = blob; }, 'image/jpeg', 0.92);
    }

    function saveShot() {
        if (!shotCanvas) return;
        const name = 'AR-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.jpg';
        const url = shotCanvas.toDataURL('image/jpeg', 0.92);
        const a = document.createElement('a');
        a.href = url;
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

        // 长按保存分享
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
            const map = { '0': 'none', '1': 'mosaic', '2': 'blur', '3': 'catEars', '4': 'crown', '5': 'glasses', '6': 'particles' };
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
        if (renderer) {
            renderer.dispose();
            renderer = null;
        }
    }

    // 调试入口：?debug 时可在控制台查看追踪状态
    if (location.search.indexOf('debug') >= 0) {
        window.__arDebug = () => JSON.parse(JSON.stringify({
            currentFx,
            modelsReady,
            view,
            cameraMap,
            rawTrack,
            soft,
            detectInterval,
            lastDetectionCost,
            backend: faceapi && faceapi.tf ? faceapi.tf.getBackend() : null,
            renderer: renderer ? renderer.getSize(new THREE.Vector2()).toArray() : null,
            camera: camera3d ? [camera3d.left, camera3d.right, camera3d.top, camera3d.bottom] : null,
            obj: Object.keys(objects).reduce((acc, k) => {
                const v = objects[k];
                acc[k] = { vis: v.visible, p: v.position.toArray(), s: v.scale.x, r: [v.rotation.x, v.rotation.y, v.rotation.z] };
                return acc;
            }, {}),
        }));
    }

    /* =============== 启动 =============== */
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
