(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const list = $('list'), drop = $('drop'), fileInput = $('file');
  const items = []; // {id, file, name, rotation, el}
  let uid = 0, building = false, lastUrl = null;

  const isHeic = (f) => /hei[cf]$/i.test(f.name) || /hei[cf]/i.test(f.type);
  const isImage = (f) => f.type.startsWith('image/') || isHeic(f) || /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(f.name);
  const fmt = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');

  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 4500);
  }

  // 작은 썸네일 생성 (원본은 건드리지 않음)
  async function makeThumb(file) {
    try {
      const bmp = await createImageBitmap(file);
      const k = Math.min(1, 320 / Math.max(bmp.width, bmp.height));
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(bmp.width * k)); cv.height = Math.max(1, Math.round(bmp.height * k));
      cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
      bmp.close && bmp.close();
      const blob = await new Promise((r) => cv.toBlob(r, 'image/webp', 0.8));
      return URL.createObjectURL(blob);
    } catch (e) {
      return URL.createObjectURL(file);
    }
  }

  function refresh() {
    items.forEach((it, i) => { it.el.querySelector('.num').textContent = i + 1; });
    const has = items.length > 0;
    $('toolbar').hidden = !has; $('make').hidden = !has;
    const total = items.reduce((s, it) => s + it.file.size, 0);
    $('count').textContent = `${items.length}장 · 원본 합계 ${fmt(total)}`;
  }

  function syncOrderFromDom() {
    const order = [...list.children].map((li) => Number(li.dataset.id));
    items.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    refresh();
  }

  function reorderDom() {
    items.forEach((it) => list.appendChild(it.el));
    refresh();
  }

  async function addFiles(files) {
    const arr = [...files].filter(isImage);
    if (!arr.length) { toast('이미지 파일이 아닙니다.'); return; }
    const errors = [];
    // 순서 보존: 먼저 자리(카드)를 만들고 변환/썸네일은 비동기로 채운다
    const pending = arr.map((file) => {
      const it = { id: ++uid, file, name: file.name, rotation: 0 };
      const li = document.createElement('li');
      li.dataset.id = it.id;
      li.className = 'busy';
      li.innerHTML = '<span class="num"></span><div class="thumb"><img alt=""></div><div class="meta"></div><div class="acts"><button type="button" data-a="rot" title="90° 회전">⟳</button><button type="button" data-a="del" title="삭제">✕</button></div>';
      li.querySelector('.meta').textContent = file.name;
      li.querySelector('.meta').title = file.name;
      it.el = li;
      items.push(it);
      list.appendChild(li);
      return it;
    });
    refresh();
    for (const it of pending) {
      try {
        if (isHeic(it.file)) {
          if (typeof heic2any === 'undefined') await loadScript('vendor/heic2any.min.js');
          const out = await heic2any({ blob: it.file, toType: 'image/png' });
          const blob = Array.isArray(out) ? out[0] : out;
          it.file = new File([blob], it.name.replace(/\.[^.]+$/, '') + '.png', { type: 'image/png' });
        }
        const url = await makeThumb(it.file);
        it.thumb = url;
        it.el.querySelector('img').src = url;
        it.el.classList.remove('busy');
        it.el.querySelector('.meta').textContent = `${it.name} · ${fmt(it.file.size)}`;
      } catch (e) {
        errors.push(`${it.name}: ${e.message || e}`);
        remove(it);
      }
    }
    refresh();
    if (errors.length) toast('추가하지 못한 파일:\n' + errors.join('\n'));
  }

  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src; s.onload = res; s.onerror = () => rej(new Error('변환 모듈을 불러오지 못했습니다'));
      document.head.appendChild(s);
    });
  }

  function remove(it) {
    const i = items.indexOf(it);
    if (i >= 0) items.splice(i, 1);
    it.el.remove();
    if (it.thumb) URL.revokeObjectURL(it.thumb);
    refresh();
  }

  list.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-a]');
    if (!b) return;
    const it = items.find((x) => x.id === Number(b.closest('li').dataset.id));
    if (!it) return;
    if (b.dataset.a === 'del') remove(it);
    else {
      it.rotation = (it.rotation + 90) % 360;
      it.el.querySelector('img').style.transform = `rotate(${it.rotation}deg)`;
    }
  });

  new Sortable(list, { animation: 150, ghostClass: 'sortable-ghost', filter: 'button', preventOnFilter: false, delay: 120, delayOnTouchOnly: true, onEnd: syncOrderFromDom });

  // 입력 경로들
  $('pick').onclick = () => fileInput.click();
  drop.onclick = (e) => { if (e.target === drop) fileInput.click(); };
  fileInput.onchange = () => { addFiles(fileInput.files); fileInput.value = ''; };
  ['dragenter', 'dragover'].forEach((ev) => document.addEventListener(ev, (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { e.preventDefault(); drop.classList.add('over'); } }));
  ['dragleave', 'drop'].forEach((ev) => document.addEventListener(ev, (e) => { if (ev === 'drop' || e.target === document || e.relatedTarget === null) drop.classList.remove('over'); }));
  document.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files.length) { e.preventDefault(); addFiles(e.dataTransfer.files); } });
  document.addEventListener('paste', (e) => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) addFiles(fs); });

  $('sortName').onclick = () => { items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })); reorderDom(); };
  $('reverse').onclick = () => { items.reverse(); reorderDom(); };
  $('clear').onclick = () => { if (confirm('모든 이미지를 목록에서 지울까요?')) [...items].forEach(remove); };

  // PDF 생성
  $('build').onclick = async () => {
    if (building || !items.length) return;
    if (list.querySelector('.busy')) { toast('이미지 준비가 끝난 뒤 눌러 주세요.'); return; }
    building = true;
    const btn = $('build'); btn.disabled = true;
    const prog = $('progress'), bar = $('bar'), ptext = $('ptext'), dl = $('dl');
    prog.hidden = false; dl.hidden = true; bar.style.width = '0';
    try {
      const name = ($('name').value.trim() || 'images').replace(/[\\/:*?"<>|]+/g, '_');
      const blob = await ImagePdf.buildPdf(items.map((i) => ({ file: i.file, rotation: i.rotation })), {
        dpi: Number($('dpi').value), title: name,
        onProgress(d, t) { bar.style.width = (d / t * 100) + '%'; ptext.textContent = `${d} / ${t}`; },
      });
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      lastUrl = URL.createObjectURL(blob);
      dl.href = lastUrl; dl.download = name + '.pdf';
      dl.textContent = `${name}.pdf 다운로드 (${items.length}쪽, ${fmt(blob.size)})`;
      dl.hidden = false; prog.hidden = true;
      dl.click();
    } catch (e) {
      prog.hidden = true;
      toast('PDF 생성 실패: ' + (e.message || e));
    } finally {
      building = false; btn.disabled = false;
    }
  };
  window.__items = items; // 테스트용
})();
