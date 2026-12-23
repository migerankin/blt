/* Reversible abstract image UI: landing choice -> create / extract, optional AES-GCM encryption */
(function () {
  'use strict';
  const $ = function (id) { return document.getElementById(id); };
  const els = {
    landingView: $('landingView'),
    createView: $('createView'),
    extractView: $('extractView'),
    srcInput: $('srcInput'),
    artInput: $('artInput'),
    chooseCreate: $('chooseCreate'),
    chooseExtract: $('chooseExtract'),
    backCreate: $('backCreate'),
    backExtract: $('backExtract'),
    styleSeg: $('styleSeg'),
    coverPanel: $('coverPanel'),
    coverInput: $('coverInput'),
    coverBtn: $('coverBtn'),
    clearCoverBtn: $('clearCoverBtn'),
    coverInfo: $('coverInfo'),
    srcCard: $('srcCard'),
    uploadCreate: $('uploadCreate'),
    srcCanvas: $('srcCanvas'),
    artCanvas: $('artCanvas'),
    artWrap: $('artWrap'),
    srcMeta: $('srcMeta'),
    artMeta: $('artMeta'),
    createKey: $('createKey'),
    createAdvToggle: $('createAdvToggle'),
    createAdvBody: $('createAdvBody'),
    reselectCreate: $('reselectCreate'),
    saveArtBtn: $('saveArtBtn'),
    saveTip: $('saveTip'),
    artInCard: $('artInCard'),
    uploadExtract: $('uploadExtract'),
    artInCanvas: $('artInCanvas'),
    outCanvas: $('outCanvas'),
    outWrap: $('outWrap'),
    artInMeta: $('artInMeta'),
    outMeta: $('outMeta'),
    extractKey: $('extractKey'),
    extractStatus: $('extractStatus'),
    extractAdvToggle: $('extractAdvToggle'),
    extractAdvBody: $('extractAdvBody'),
    reselectExtract: $('reselectExtract'),
    saveOutBtn: $('saveOutBtn'),
    lightbox: $('lightbox'),
    lightboxImg: $('lightboxImg')
  };
  const MAX_SRC_SIDE = 800;
  const state = {
    view: 'landing',
    createSrc: null,
    createSeed: '',
    createGenSeq: 0,
    createTimer: 0,
    art: null,
    style: 'custom',
    coverImg: null,
    coverName: '',
    extractData: null,
    extractInfo: null,
    extractSeq: 0,
    extractTimer: 0,
    out: null
  };

  function randomSeed() {
    if (window.crypto && crypto.getRandomValues) {
      const a = new Uint8Array(4);
      crypto.getRandomValues(a);
      return Array.from(a, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    }
    return Math.floor(Math.random() * 0xFFFFFFFF).toString(16);
  }
  function setStatus(el, text, kind) {
    el.textContent = text;
    el.className = 'status' + (kind ? ' ' + kind : '');
  }
  function measureImageDataMB(img) {
    return new Promise(function (resolve) {
      if (!img || !img.width || !img.height) { resolve('—'); return; }
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0);
      c.toBlob(function (blob) {
        resolve(blob ? (blob.size / 1048576).toFixed(2) + ' MB' : '—');
      }, 'image/png');
    });
  }
  function setLoading(el, on) {
    if (!el) return;
    el.classList.toggle('loading', !!on);
  }
  const MIN_LOADING_MS = 2000;
  const loadingSince = { create: 0, extract: 0 };
  function startLoading(wrap, key) {
    loadingSince[key] = performance.now();
    setLoading(wrap, true);
  }
  function stopLoadingMin(wrap, key, isCurrent) {
    const wait = Math.max(0, MIN_LOADING_MS - (performance.now() - loadingSince[key]));
    if (wait <= 0) {
      setLoading(wrap, false);
      return;
    }
    setTimeout(function () {
      if (isCurrent && !isCurrent()) return;
      setLoading(wrap, false);
    }, wait);
  }
  function waitLoadingMin(key) {
    const wait = Math.max(0, MIN_LOADING_MS - (performance.now() - loadingSince[key]));
    return new Promise(function (resolve) { setTimeout(resolve, wait); });
  }
  function setAdvanced(toggle, body, open) {
    body.classList.toggle('hidden', !open);
    toggle.classList.toggle('open', !!open);
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  function isCustomStyle() {
    return state.style === 'custom';
  }
  function imageDataToCanvas(canvas, img) {
    canvas.width = img.width;
    canvas.height = img.height;
    const copy = new Uint8ClampedArray(img.data.length);
    copy.set(img.data);
    canvas.getContext('2d').putImageData(new ImageData(copy, img.width, img.height), 0, 0);
  }
  function clearCanvas(canvas) {
    if (!canvas.width || !canvas.height) return;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  function downloadCanvas(canvas, filename) {
    canvas.toBlob(function (blob) {
      if (!blob) return;
      const a = document.createElement('a');
      const url = URL.createObjectURL(blob);
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
    }, 'image/png');
  }
  function showView(name) {
    state.view = name;
    els.landingView.classList.toggle('hidden', name !== 'landing');
    els.createView.classList.toggle('hidden', name !== 'create');
    els.extractView.classList.toggle('hidden', name !== 'extract');
    if (name !== 'create') {
      clearTimeout(state.createTimer);
      state.createGenSeq++;
      setLoading(els.artWrap, false);
    }
    if (name !== 'extract') {
      clearTimeout(state.extractTimer);
      state.extractSeq++;
      setLoading(els.outWrap, false);
    }
  }

  // ---------- create flow ----------
  function loadImageFile(file, onLoad) {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = function () {
      URL.revokeObjectURL(url);
      onLoad(img);
    };
    img.onerror = function () {
      URL.revokeObjectURL(url);
      onLoad(null);
    };
    img.src = url;
  }

  function updateCoverUI() {
    const custom = isCustomStyle();
    els.coverPanel.classList.toggle('hidden', !custom);
    const has = !!state.coverImg;
    els.clearCoverBtn.hidden = !has;
    els.coverBtn.textContent = has ? '更换表图' : '选择表图';
    if (!custom) return;
    if (has) {
      const iw = state.coverImg.naturalWidth || state.coverImg.width;
      const ih = state.coverImg.naturalHeight || state.coverImg.height;
      els.coverInfo.textContent = '表图：' + state.coverName + ' · ' + iw + '×' + ih;
    } else {
      els.coverInfo.textContent = '选择图片作为表图';
    }
  }

  const NAIWA_FILES = ['naiwa/naiwa01.jpg', 'naiwa/naiwa02.jpg', 'naiwa/naiwa03.jpg'];
  function loadNaiwaCover(done) {
    const pick = NAIWA_FILES[Math.floor(Math.random() * NAIWA_FILES.length)];
    const img = new Image();
    img.onload = function () {
      state.coverImg = img;
      state.coverName = pick.split('/').pop();
      updateCoverUI();
      if (done) done(true);
    };
    img.onerror = function () {
      state.coverImg = null;
      state.coverName = '';
      updateCoverUI();
      if (done) done(false);
    };
    img.src = pick;
  }

  const EMOJIS = ['😀', '😂', '🥰', '😎', '🤔', '😭', '🥳', '😍', '🤩', '😴', '🤯', '😇',
    '🐶', '🐱', '🐼', '🦊', '🐸', '🦄', '🐙', '🐳', '🦋', '🌻', '🌈', '🍉', '🍕', '🍩',
    '⚽', '🎈', '🎉', '🚀', '⭐', '🔥', '💎', '🎯'];
  function createEmojiCover() {
    const emoji = EMOJIS[Math.floor(Math.random() * EMOJIS.length)];
    const size = 640;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d');
    const bgs = ['#f7f9f9', '#fff3d6', '#e8f4ff', '#ffe9ef', '#eafaf1'];
    ctx.fillStyle = bgs[Math.floor(Math.random() * bgs.length)];
    ctx.fillRect(0, 0, size, size);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '440px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
    ctx.fillText(emoji, size / 2, size / 2 + 22);
    state.coverImg = c;
    state.coverName = emoji;
    updateCoverUI();
  }

  function prepareCover(plan, img) {
    const c = document.createElement('canvas');
    c.width = plan.width;
    c.height = plan.height;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, plan.width, plan.height);
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;
    if (plan.fit === 'crop') {
      const scale = Math.max(plan.width / iw, plan.height / ih);
      const sw = plan.width / scale;
      const sh = plan.height / scale;
      const sx = (iw - sw) / 2;
      const sy = (ih - sh) / 2;
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, plan.width, plan.height);
    } else {
      ctx.drawImage(img, 0, 0, plan.width, plan.height);
    }
    return ctx.getImageData(0, 0, plan.width, plan.height);
  }

  function setCreateSource(img, metaText) {
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;
    const scale = Math.min(1, MAX_SRC_SIDE / Math.max(iw, ih));
    const sw = Math.max(1, Math.round(iw * scale));
    const sh = Math.max(1, Math.round(ih * scale));
    const off = document.createElement('canvas');
    off.width = sw; off.height = sh;
    const ctx = off.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, sw, sh);
    ctx.drawImage(img, 0, 0, sw, sh);
    state.createSrc = ctx.getImageData(0, 0, sw, sh);
    state.createSeed = randomSeed();
    state.art = null;
    els.srcCard.classList.add('has-image');
    imageDataToCanvas(els.srcCanvas, state.createSrc);
    els.srcMeta.textContent = metaText + (scale < 1 ? ' · 缩放至 ' + sw + '×' + sh : '');
    els.artMeta.textContent = '制作中…';
    els.saveArtBtn.disabled = true;
    generateArtwork();
  }

  function loadDemoCreate() {
    const img = new Image();
    img.onload = function () {
      setCreateSource(img, '示例图 · ' + img.naturalWidth + ' × ' + img.naturalHeight);
    };
    img.onerror = function () {
      els.artMeta.textContent = '示例图加载失败';
    };
    img.src = window.DOG_DATA_URL;
  }

  async function generateArtwork() {
    if (!state.createSrc) return;
    clearTimeout(state.createTimer);
    const seq = ++state.createGenSeq;
    const key = els.createKey.value.trim();
    const style = state.style;
    const custom = style === 'custom';
    const useCover = custom || style === 'naiwa' || style === 'emoji';
    if (style === 'emoji' && !state.coverImg) createEmojiCover();
    if (style === 'naiwa' && !state.coverImg) {
      loadNaiwaCover(function (ok) {
        if (!ok) {
          els.artMeta.textContent = '表图加载失败';
          stopLoadingMin(els.artWrap, 'create', function () { return seq === state.createGenSeq; });
          return;
        }
        if (state.style === 'naiwa') generateArtwork();
      });
      return;
    }
    if (custom && !state.coverImg) {
      state.art = null;
      els.artCanvas.width = 0;
      els.artCanvas.height = 0;
      els.artMeta.textContent = '—';
      els.saveArtBtn.disabled = true;
      els.saveTip.classList.add('hidden');
      setLoading(els.artWrap, false);
      return;
    }
    els.saveArtBtn.disabled = true;
    els.saveTip.classList.add('hidden');
    startLoading(els.artWrap, 'create');
    try {
      let coverData = null;
      let plan = null;
      let prepared = null;
      if (useCover) {
        prepared = await ReversibleImage.preparePayload(state.createSrc, { key: key });
        const cw = state.coverImg.naturalWidth || state.coverImg.width;
        const ch = state.coverImg.naturalHeight || state.coverImg.height;
        plan = ReversibleImage.planTransform(state.createSrc.width, state.createSrc.height, {
          key: key,
          payloadBytes: prepared.payloadBytes,
          coverWidth: cw,
          coverHeight: ch
        });
        coverData = prepareCover(plan, state.coverImg);
      }
      const res = await ReversibleImage.transform(state.createSrc, {
        style: useCover ? 'bauhaus' : style,
        seed: state.createSeed,
        key: key,
        cover: coverData,
        prepared: prepared
      });
      if (seq !== state.createGenSeq) return;
      const rec = await ReversibleImage.inverse(res.imageData, { key: key });
      if (seq !== state.createGenSeq) return;
      let diff = 0;
      const a = state.createSrc.data, b = rec.imageData.data;
      for (let i = 0; i < state.createSrc.width * state.createSrc.height; i++) {
        const j = i * 4;
        if (a[j] !== b[j] || a[j + 1] !== b[j + 1] || a[j + 2] !== b[j + 2]) diff++;
      }
      if (diff !== 0) throw new Error('可逆自检失败（差异 ' + diff + ' 像素）');
      const sizeText = await measureImageDataMB(res.imageData);
      await waitLoadingMin('create');
      if (seq !== state.createGenSeq) return;
      state.art = res;
      imageDataToCanvas(els.artCanvas, res.imageData);
      els.artMeta.textContent = sizeText;
      els.saveArtBtn.disabled = false;
      els.saveTip.classList.remove('hidden');
      setLoading(els.artWrap, false);
    } catch (err) {
      if (seq !== state.createGenSeq) return;
      await waitLoadingMin('create');
      if (seq !== state.createGenSeq) return;
      state.art = null;
      els.artMeta.textContent = '制作失败';
      els.saveArtBtn.disabled = true;
      els.saveTip.classList.add('hidden');
      setLoading(els.artWrap, false);
    }
  }

  els.srcInput.addEventListener('change', function (e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    loadImageFile(file, function (img) {
      if (!img) return;
      setCreateSource(img, file.name + ' · ' + (img.naturalWidth || img.width) + ' × ' + (img.naturalHeight || img.height));
    });
  });

  els.styleSeg.addEventListener('click', function (e) {
    const btn = e.target.closest('button[data-style]');
    if (!btn) return;
    const prev = state.style;
    state.style = btn.dataset.style;
    Array.prototype.forEach.call(els.styleSeg.querySelectorAll('button'), function (b) {
      b.classList.toggle('active', b === btn);
    });
    if ((prev === 'naiwa' || prev === 'emoji') && state.style !== prev) {
      state.coverImg = null;
      state.coverName = '';
    }
    updateCoverUI();
    if (state.style === 'naiwa') {
      if (state.createSrc) startLoading(els.artWrap, 'create');
      loadNaiwaCover(function (ok) {
        if (state.style !== 'naiwa') return;
        if (!ok) {
          els.artMeta.textContent = '表图加载失败';
          stopLoadingMin(els.artWrap, 'create', function () { return state.style === 'naiwa'; });
          return;
        }
        if (state.createSrc) generateArtwork();
      });
    } else if (state.style === 'emoji') {
      createEmojiCover();
      if (state.createSrc) generateArtwork();
    } else if (state.createSrc) {
      generateArtwork();
    }
  });

  els.createKey.addEventListener('input', function () {
    if (!state.createSrc) return;
    clearTimeout(state.createTimer);
    state.createGenSeq++;
    els.saveArtBtn.disabled = true;
    els.saveTip.classList.add('hidden');
    if (!(isCustomStyle() && !state.coverImg)) setLoading(els.artWrap, true);
    state.createTimer = setTimeout(generateArtwork, 350);
  });

  els.saveArtBtn.addEventListener('click', function () {
    if (!state.art) return;
    const m = state.art.meta;
    const tag = m.cover ? 'cover' : state.style;
    downloadCanvas(
      els.artCanvas,
      'abstract_' + tag + '_' + (m.encrypted ? 'enc' : 'plain') + '_' + m.outWidth + 'x' + m.outHeight + '.png'
    );
  });

  els.reselectCreate.addEventListener('click', function () {
    els.srcInput.value = '';
    els.srcInput.click();
  });

  els.coverBtn.addEventListener('click', function () {
    els.coverInput.value = '';
    els.coverInput.click();
  });
  els.coverInput.addEventListener('change', function (e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    loadImageFile(file, function (img) {
      if (!img) {
        els.coverInfo.textContent = '图片读取失败';
        return;
      }
      state.coverImg = img;
      state.coverName = file.name;
      updateCoverUI();
      if (state.createSrc && isCustomStyle()) generateArtwork();
    });
  });
  els.clearCoverBtn.addEventListener('click', function () {
    state.coverImg = null;
    state.coverName = '';
    updateCoverUI();
    if (state.createSrc && isCustomStyle()) generateArtwork();
  });

  // ---------- extract flow ----------
  function loadExtractData(imageData, metaText) {
    state.extractData = imageData;
    state.extractInfo = null;
    state.out = null;
    els.artInCard.classList.add('has-image');
    imageDataToCanvas(els.artInCanvas, imageData);
    els.artInMeta.textContent = metaText;
    els.outMeta.textContent = '—';
    els.outCanvas.width = 0;
    els.outCanvas.height = 0;
    els.extractKey.value = '';
    els.saveOutBtn.disabled = true;
    setLoading(els.outWrap, false);
    const info = ReversibleImage.inspect(imageData);
    if (!info.valid) {
      setStatus(els.extractStatus, info.error || '不是有效的可逆抽象画', 'err');
      return;
    }
    state.extractInfo = info;
    if (info.encrypted) {
      setAdvanced(els.extractAdvToggle, els.extractAdvBody, true);
      setStatus(els.extractStatus, '该表里图已加密，请输入解密密钥', 'err');
      return;
    }
    runExtract();
  }

  async function runExtract() {
    if (!state.extractData) return;
    clearTimeout(state.extractTimer);
    const seq = ++state.extractSeq;
    const key = els.extractKey.value.trim();
    if (state.extractInfo && state.extractInfo.encrypted && !key) {
      els.saveOutBtn.disabled = true;
      setLoading(els.outWrap, false);
      setAdvanced(els.extractAdvToggle, els.extractAdvBody, true);
      setStatus(els.extractStatus, '该表里图已加密，请输入解密密钥', 'err');
      return;
    }
    els.saveOutBtn.disabled = true;
    startLoading(els.outWrap, 'extract');
    setStatus(els.extractStatus, key ? '解密还原中…' : '还原中…', 'busy');
    try {
      const res = await ReversibleImage.inverse(state.extractData, { key: key });
      if (seq !== state.extractSeq) return;
      const sizeText = await measureImageDataMB(res.imageData);
      await waitLoadingMin('extract');
      if (seq !== state.extractSeq) return;
      state.out = res;
      imageDataToCanvas(els.outCanvas, res.imageData);
      els.outMeta.textContent = sizeText;
      els.saveOutBtn.disabled = false;
      setLoading(els.outWrap, false);
      setStatus(els.extractStatus, (res.encrypted ? '解密成功 √' : '还原成功'), 'ok');
    } catch (err) {
      if (seq !== state.extractSeq) return;
      await waitLoadingMin('extract');
      if (seq !== state.extractSeq) return;
      state.out = null;
      els.outMeta.textContent = '—';
      els.outCanvas.width = 0;
      els.outCanvas.height = 0;
      els.saveOutBtn.disabled = true;
      setLoading(els.outWrap, false);
      setStatus(els.extractStatus, err && err.message ? err.message : '还原失败', 'err');
    }
  }

  els.artInput.addEventListener('change', function (e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    loadImageFile(file, function (img) {
      if (!img) {
        setStatus(els.extractStatus, '文件读取失败', 'err');
        return;
      }
      const c = document.createElement('canvas');
      c.width = img.naturalWidth || img.width;
      c.height = img.naturalHeight || img.height;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, c.width, c.height);
      loadExtractData(data, file.name + ' · ' + c.width + ' × ' + c.height);
    });
  });

  els.extractKey.addEventListener('input', function () {
    if (!state.extractData) return;
    clearTimeout(state.extractTimer);
    state.extractSeq++;
    els.saveOutBtn.disabled = true;
    const key = els.extractKey.value.trim();
    if (state.extractInfo && state.extractInfo.encrypted && !key) {
      setAdvanced(els.extractAdvToggle, els.extractAdvBody, true);
      setLoading(els.outWrap, false);
      setStatus(els.extractStatus, '该表里图已加密，请输入解密密钥', 'err');
      return;
    }
    setLoading(els.outWrap, true);
    setStatus(els.extractStatus, key ? '解密还原中…' : '还原中…', 'busy');
    state.extractTimer = setTimeout(runExtract, 300);
  });

  els.saveOutBtn.addEventListener('click', function () {
    if (!state.out) return;
    downloadCanvas(els.outCanvas, 'restored_' + state.out.width + 'x' + state.out.height + '.png');
  });

  els.reselectExtract.addEventListener('click', function () {
    els.artInput.value = '';
    els.artInput.click();
  });
  els.uploadCreate.addEventListener('click', function () {
    els.srcInput.value = '';
    els.srcInput.click();
  });
  els.uploadExtract.addEventListener('click', function () {
    els.artInput.value = '';
    els.artInput.click();
  });

  // ---------- advanced toggles ----------
  function bindAdvanced(toggle, body) {
    toggle.addEventListener('click', function () {
      setAdvanced(toggle, body, body.classList.contains('hidden'));
    });
  }
  bindAdvanced(els.createAdvToggle, els.createAdvBody);
  bindAdvanced(els.extractAdvToggle, els.extractAdvBody);

  // ---------- lightbox ----------
  function closeLightbox() {
    els.lightbox.classList.add('hidden');
    els.lightboxImg.removeAttribute('src');
  }
  function openLightbox(canvas) {
    if (!canvas || !canvas.width || !canvas.height) return;
    els.lightboxImg.src = canvas.toDataURL('image/png');
    els.lightbox.classList.remove('hidden');
  }
  Array.prototype.forEach.call(document.querySelectorAll('.img-card canvas'), function (c) {
    c.addEventListener('click', function () { openLightbox(c); });
  });
  els.lightbox.addEventListener('click', closeLightbox);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !els.lightbox.classList.contains('hidden')) closeLightbox();
  });

  // ---------- reset on back ----------
  function resetCreateState() {
    clearTimeout(state.createTimer);
    state.createGenSeq++;
    state.createSrc = null;
    state.createSeed = '';
    state.art = null;
    state.coverImg = null;
    state.coverName = '';
    els.srcInput.value = '';
    els.coverInput.value = '';
    els.createKey.value = '';
    els.srcCard.classList.remove('has-image');
    els.srcCanvas.width = 0;
    els.srcCanvas.height = 0;
    els.artCanvas.width = 0;
    els.artCanvas.height = 0;
    setLoading(els.artWrap, false);
    els.srcMeta.textContent = '未选择图片';
    els.artMeta.textContent = '—';
    els.saveArtBtn.disabled = true;
    els.saveTip.classList.add('hidden');
    setAdvanced(els.createAdvToggle, els.createAdvBody, false);
    updateCoverUI();
  }
  function resetExtractState() {
    clearTimeout(state.extractTimer);
    state.extractSeq++;
    state.extractData = null;
    state.extractInfo = null;
    state.out = null;
    els.artInput.value = '';
    els.extractKey.value = '';
    els.artInCard.classList.remove('has-image');
    els.artInCanvas.width = 0;
    els.artInCanvas.height = 0;
    els.outCanvas.width = 0;
    els.outCanvas.height = 0;
    setLoading(els.outWrap, false);
    els.artInMeta.textContent = '未选择文件';
    els.outMeta.textContent = '—';
    els.saveOutBtn.disabled = true;
    setAdvanced(els.extractAdvToggle, els.extractAdvBody, false);
    setStatus(els.extractStatus, '请点击左侧卡片选择表里图', '');
  }

  // ---------- landing / navigation ----------
  els.chooseCreate.addEventListener('click', function () {
    showView('create');
    updateCoverUI();
  });
  els.chooseExtract.addEventListener('click', function () {
    showView('extract');
    if (!state.extractData) setStatus(els.extractStatus, '请点击左侧卡片选择表里图', '');
  });
  els.backCreate.addEventListener('click', function () {
    showView('landing');
    resetCreateState();
  });
  els.backExtract.addEventListener('click', function () {
    showView('landing');
    resetExtractState();
  });

  // optional demo hooks for automated visual testing: ?demo=create or ?demo=extract (not shown in UI)
  (async function init() {
    showView('landing');
    updateCoverUI();
    try {
      const q = new URLSearchParams(window.location.search);
      if (q.get('demo') === 'create') {
        showView('create');
        const st = q.get('style');
        if (st && (st === 'custom' || st === 'bauhaus' || st === 'naiwa' || st === 'emoji')) {
          state.style = st;
          Array.prototype.forEach.call(els.styleSeg.querySelectorAll('button'), function (b) {
            b.classList.toggle('active', b.dataset.style === st);
          });
        }
        if (q.get('key')) {
          els.createKey.value = q.get('key');
          setAdvanced(els.createAdvToggle, els.createAdvBody, true);
        }
        if (q.get('cover') === '1') {
          const c = document.createElement('canvas');
          c.width = 800;
          c.height = 500;
          const cx = c.getContext('2d');
          const g = cx.createLinearGradient(0, 0, 800, 500);
          g.addColorStop(0, '#f7c948');
          g.addColorStop(0.5, '#ef5b5b');
          g.addColorStop(1, '#3ab0a2');
          cx.fillStyle = g;
          cx.fillRect(0, 0, 800, 500);
          cx.fillStyle = 'rgba(255,255,255,0.75)';
          cx.beginPath();
          cx.arc(600, 140, 90, 0, Math.PI * 2);
          cx.fill();
          cx.fillStyle = 'rgba(20,20,30,0.75)';
          cx.fillRect(60, 300, 280, 120);
          state.coverImg = c;
          state.coverName = '示例外衣 800x500';
          state.style = 'custom';
          Array.prototype.forEach.call(els.styleSeg.querySelectorAll('button'), function (b) {
            b.classList.toggle('active', b.dataset.style === 'custom');
          });
        }
        updateCoverUI();
        loadDemoCreate();
      } else if (q.get('demo') === 'extract') {
        showView('extract');
        const key = q.get('key') || '';
        const img = new Image();
        img.onload = async function () {
          try {
            const c = document.createElement('canvas');
            c.width = img.naturalWidth || img.width;
            c.height = img.naturalHeight || img.height;
            const ctx = c.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(img, 0, 0);
            const srcData = ctx.getImageData(0, 0, c.width, c.height);
            const art = await ReversibleImage.transform(srcData, { style: 'bauhaus', seed: 'demo', key: key });
            loadExtractData(art.imageData, '示例抽象画 · ' + art.imageData.width + '×' + art.imageData.height);
            if (key) {
              els.extractKey.value = key;
              runExtract();
            }
          } catch (e) {
            setStatus(els.extractStatus, '演示制作失败：' + (e && e.message ? e.message : e), 'err');
          }
        };
        img.src = window.DOG_DATA_URL;
      }
    } catch (e) { /* ignore */ }
  })();
})();
