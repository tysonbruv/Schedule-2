/* Deduction receipt workflow. OCR suggests details; the user reviews them.
   Originals are stored by receipt-store.js, independently of receipt summaries. */
(() => {
  'use strict';
  const WARNING = 'Check the business name, date and total against your original receipt. Scanning can make mistakes.';
  const EXPLANATION = 'Reading every receipt accurately is harder because shops use different layouts, abbreviations and date formats. Faded print, folds and blurry photos also make it tougher.';
  const $ = id => document.getElementById(id);
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const currency = value => new Intl.NumberFormat('en-AU', {style:'currency',currency:'AUD'}).format(value || 0);
  const uid = () => crypto.randomUUID();
  const copy = object => JSON.parse(JSON.stringify(object));
  let session = null;
  let scanGeneration = 0;
  let worker = null;
  let engineLoading;
  const temporaryURLs = new Set();
  const thumbnails = new Map();

  // Prefer missing data to invented receipt details. Amounts are never inferred
  // from a bank card number, a subtotal or the sum of uncertain OCR item rows.
  function validDate(year, month, day) {
    const date = new Date(Date.UTC(+year, +month - 1, +day));
    return +year >= 2000 && +year <= 2100 && date.getUTCFullYear() === +year && date.getUTCMonth() === +month - 1 && date.getUTCDate() === +day
      ? `${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}` : '';
  }
  function parseReceipt(text) {
    const lines = String(text).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    let date = '';
    for (const line of lines) {
      let match = line.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
      if (match) date = validDate(match[1], match[2], match[3]);
      else {
        match = line.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2}|\d{2})\b/);
        if (match) date = validDate(match[3].length === 2 ? '20' + match[3] : match[3],match[2],match[1]);
        else {
          match = line.match(/\b(\d{1,2})[\s/-]+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s,/-]+(20\d{2})\b/i);
          if (match) date = validDate(match[3], ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].indexOf(match[2].toLowerCase()) + 1, match[1]);
        }
      }
      if (date) break;
    }
    const totalLines = lines.filter(line => /\b(total|amount\s+due|amount\s+paid)\b/i.test(line) && !/\b(sub\s*total|subtotal|gst|tax|savings|change|tender|cash\s+out)\b/i.test(line));
    let total = '';
    for (const line of totalLines) {
      const amounts = line.match(/(?:\$\s*)?\d[\d,]*\.\d{2}\b/g);
      if (amounts) total = Number(amounts.at(-1).replace(/[$,\s]/g,''));
    }
    const business = lines.slice(0,8).find(line => /[a-z]{3}/i.test(line) && !/\b(abn|acn|tel|phone|receipt|invoice|tax|www|https|thank|date|served|cashier)\b/i.test(line) && !/\d{5,}|@/.test(line)) || '';
    const items = lines.filter(line => /\d+\.\d{2}\s*$/.test(line) && /[a-z]/i.test(line) && !/\b(total|sub\s*total|subtotal|gst|tax|cash|eftpos|card|visa|mastercard|change|tender|balance|amount|saving|abn|date)\b/i.test(line)).slice(0,100);
    return {business,date,total,items,notes:'',source:'scan'};
  }

  const style = document.createElement('style');
  style.textContent = `
    .receipt-entry{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:18px;padding-top:16px;border-top:1px solid var(--border)}
    .receipt-entry small{color:var(--muted);font-size:11px}.receipt-button{min-height:42px;border:1px solid var(--border);background:var(--input);color:var(--text);border-radius:10px;padding:9px 13px;font-family:inherit;font-size:12px;font-weight:500;cursor:pointer}
    .receipt-primary{background:#0071e3;border-color:#0071e3;color:#fff}.receipt-button:disabled{opacity:.5;cursor:wait}.receipt-button:focus-visible{outline:3px solid #78b5ff;outline-offset:3px}
    .receipt-toolbar{grid-column:1 / -1;display:flex;gap:9px;align-items:center;flex-wrap:wrap;margin-top:9px}.receipt-toolbar button{font-size:11px}.receipt-thumb{width:42px;height:52px;object-fit:cover;border-radius:5px;display:block;background:var(--input)}
    .receipt-photo-button{padding:3px;min-width:48px}.receipt-card.card{flex-wrap:wrap;height:auto}.receipt-card .receipt-toolbar{flex-basis:100%;width:100%}
    dialog.receipt-dialog{width:min(620px,calc(100% - 24px));max-width:620px;max-height:90vh;max-height:90dvh;box-sizing:border-box;padding:0;border:1px solid var(--border);border-radius:23px;color:var(--text);background:var(--panel);box-shadow:0 22px 100px #0005;overflow:auto;overscroll-behavior:contain}
    .receipt-dialog::backdrop{background:#10172280;backdrop-filter:blur(5px)}.receipt-dialog *{box-sizing:border-box}.receipt-dialog header{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:23px 24px 8px;margin:0}.receipt-dialog h2{font-size:22px;letter-spacing:-.5px;margin:0}.receipt-close{font-size:23px;padding:2px;width:42px;flex-shrink:0}.receipt-body{padding:14px 24px 24px}
    .receipt-body p{font-size:13px;line-height:1.7;margin:0 0 16px;color:var(--muted)}.receipt-actions{display:flex;gap:9px;flex-wrap:wrap;margin-top:20px}.receipt-actions button{flex:1}.receipt-body label{display:block;font-size:12px;margin:16px 0 7px;color:var(--muted)}
    .receipt-body input:not([type=range]),.receipt-body textarea{display:block;width:100%;border:1px solid var(--border);border-radius:10px;padding:12px;background:var(--input);color:var(--text);font:inherit;font-size:16px;min-height:44px}.receipt-body textarea{min-height:110px;resize:vertical}.receipt-fields{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}
    .receipt-notice{padding:16px;background:var(--input);border:1px solid var(--border);border-radius:12px;margin-top:22px}.receipt-notice strong{display:block;font-size:13px;line-height:1.7}.receipt-notice p{font-size:12px;margin:10px 0 0}.receipt-error{color:var(--red)!important;white-space:pre-line}.receipt-status{font-size:12px;line-height:1.6;min-height:20px;margin:14px 0!important}
    .receipt-scan{position:relative;overflow:hidden;max-height:350px;background:#16181c;border-radius:12px;text-align:center}.receipt-scan canvas{display:block;max-width:100%;max-height:350px;width:auto;height:auto;margin:auto}.receipt-scan.scanning:after{content:'';position:absolute;left:0;right:0;height:3px;top:0;background:#66b6ff;box-shadow:0 0 25px 10px #0071e360;animation:receipt-sweep 2.2s ease-in-out infinite}.receipt-scan.scanning{outline:1px solid #63b0ff}
    @keyframes receipt-sweep{0%{top:0}50%{top:98%}100%{top:0}}@media(prefers-reduced-motion:reduce){.receipt-scan.scanning:after{animation:none;top:50%}}
    .receipt-crop{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}.receipt-crop input{width:100%}.receipt-body details{margin-top:16px;font-size:12px;color:var(--muted)}.receipt-body details summary{cursor:pointer;min-height:32px}.receipt-paper{background:white;color:#151515;border:1px solid #dedede;border-radius:5px;padding:28px 24px;box-shadow:0 5px 22px #0001}.receipt-paper h3{font-size:24px;margin:13px 0 8px;overflow-wrap:anywhere}.receipt-paper .receipt-label{font-size:10px;letter-spacing:1.5px;text-transform:uppercase;color:#666}.receipt-paper p{color:#666;font-size:12px;white-space:pre-wrap}.receipt-paper ul{padding:0;list-style:none;margin:20px 0}.receipt-paper li{padding:10px 0;border-bottom:1px solid #eee;font-size:13px;white-space:pre-wrap;overflow-wrap:anywhere}.receipt-paper .receipt-total{display:flex;justify-content:space-between;gap:12px;padding-top:20px;border-top:1px solid #ddd;font-size:18px}.receipt-paper footer{border-top:1px solid #eee;padding-top:16px;font-size:10px;color:#777;margin-top:24px}
    .receipt-photo-viewport{overflow:auto;max-height:60vh;background:var(--input);border-radius:10px;touch-action:pan-x pan-y pinch-zoom}.receipt-photo-viewport img{display:block;width:100%;max-width:none;height:auto}.receipt-delete{color:var(--red);background:transparent}.receipt-dialog .receipt-status button{font-size:11px;margin-left:8px}.receipt-back{margin-bottom:16px}html.receipt-modal-open{overflow-y:hidden!important}
    @media(max-width:480px){.receipt-dialog header{padding:18px 18px 8px}.receipt-body{padding:10px 18px 20px}.receipt-fields{grid-template-columns:1fr}.receipt-paper{padding:24px 18px}.receipt-actions button{flex-basis:40%}}
  `;
  document.head.append(style);
  const dialog = document.createElement('dialog');
  dialog.className = 'receipt-dialog';
  dialog.setAttribute('aria-labelledby','receipt-title');
  dialog.innerHTML = '<header><h2 id="receipt-title">Add a receipt</h2><button type="button" class="receipt-button receipt-close" aria-label="Close receipt">×</button></header><div class="receipt-body" id="receipt-body"></div>';
  document.body.append(dialog);
  dialog.querySelector('.receipt-close').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    cancelScan();session = null;
    temporaryURLs.forEach(url => URL.revokeObjectURL(url));temporaryURLs.clear();
    document.documentElement.classList.remove('receipt-modal-open');
  });
  function show(title, html) {
    $('receipt-title').textContent = title;
    $('receipt-body').innerHTML = html;
    if (!dialog.open) { dialog.showModal();document.documentElement.classList.add('receipt-modal-open'); }
    dialog.scrollTop = 0;
  }
  function button(text, id, primary=false) { return `<button type="button" class="receipt-button ${primary?'receipt-primary':''}" id="${id}">${text}</button>`; }
  function error(message) { const target=$('receipt-status');if(target){target.textContent=message;target.classList.add('receipt-error');} }
  function ensureCurrent() {
    if (!session || !taxStore.isCurrent?.() || key('d') !== session.ledgerKey) throw new Error('The account or financial year changed. Close this receipt and reopen it.');
  }
  function existingEntry() { return session?.entryId ? deductions.find(entry => entry._deductionId === session.entryId) : null; }
  function refreshLists() { updateUI();renderFullList('deduction'); }
  function start(entry=null) {
    if (entry && !entry._deductionId) { entry._deductionId=uid();saveCurrentFY(); }
    session={ledgerKey:key('d'), entryId:entry?._deductionId || null, photoId:entry?.receipt?.photoId || null, original:null,image:null,rotation:0,crop:{left:0,right:0,top:0,bottom:0},summary:entry?.receipt?.summary ? copy(entry.receipt.summary) : null,amount:entry?.amount ?? null};
    showChoose();
  }
  function showChoose() {
    show('Add a receipt', `<p>Take a clear photo or choose one from your device. The original stays separate from your editable summary.</p><div class="receipt-actions">${button('Take photo','receipt-camera',true)}${button('Choose photo','receipt-choose')}</div><input id="receipt-camera-file" type="file" accept="image/*" capture="environment" hidden><input id="receipt-file" type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif" hidden><p class="receipt-status" id="receipt-status" role="status">JPEG, PNG, WebP or HEIC · up to 12 MB. Scanner downloads need internet on first use.</p><div class="receipt-actions">${button('Enter details manually','receipt-manual')}</div>`);
    $('receipt-camera').onclick=()=> $('receipt-camera-file').click();
    $('receipt-choose').onclick=()=> $('receipt-file').click();
    [$('receipt-camera-file'),$('receipt-file')].forEach(input => input.onchange=()=>readPhoto(input.files[0]));
    $('receipt-manual').onclick=()=>{session.summary ||= {business:'',date:'',total:'',items:[],notes:'',source:'manual'};showEditor();};
  }
  async function readPhoto(file) {
    if (!file) return;
    const active=session;
    try {
      ensureCurrent();
      if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(file.type) || file.size > 12*1024*1024 || !file.size) throw new Error('Choose a JPEG, PNG, WebP or HEIC image below 12 MB.');
      const url=URL.createObjectURL(file);temporaryURLs.add(url);
      const image=new Image();
      await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=()=>reject(new Error('This photo format could not be opened. Try a JPEG or PNG.'));image.src=url;});
      if (session !== active) return;
      ensureCurrent();
      session.original=file;session.image=image;session.rotation=0;
      showScan();
    } catch (cause) { if(session===active) error(cause.message); }
  }
  function scanCanvas() {
    const image=session.image;
    const rotated=document.createElement('canvas');
    const scale=Math.min(1,2400/Math.max(image.naturalWidth,image.naturalHeight));
    const w=Math.round(image.naturalWidth*scale), h=Math.round(image.naturalHeight*scale);
    const sideways=session.rotation%180!==0;
    rotated.width=sideways?h:w;rotated.height=sideways?w:h;
    const ctx=rotated.getContext('2d');
    ctx.translate(rotated.width/2,rotated.height/2);ctx.rotate(session.rotation*Math.PI/180);ctx.drawImage(image,-w/2,-h/2,w,h);
    const crop=session.crop;
    const result=document.createElement('canvas');
    result.width=Math.round(rotated.width*(1-(crop.left+crop.right)/100));
    result.height=Math.round(rotated.height*(1-(crop.top+crop.bottom)/100));
    result.getContext('2d').drawImage(rotated,rotated.width*crop.left/100,rotated.height*crop.top/100,result.width,result.height,0,0,result.width,result.height);
    return result;
  }
  function showScan() {
    show('Ready to scan', `<p>Keep the print upright and trim any background if needed. Cropping and rotating only affect the scan; your original is kept unchanged.</p><div class="receipt-scan" id="receipt-scan-image"></div><details><summary>Rotate or crop the scan</summary>${button('Rotate 90°','receipt-rotate')}<div class="receipt-crop">${['top','bottom','left','right'].map(edge=>`<label>${edge[0].toUpperCase()+edge.slice(1)} <input type="range" data-crop="${edge}" min="0" max="40" value="${session.crop[edge]}" aria-label="Crop ${edge}"></label>`).join('')}</div></details><p class="receipt-status" id="receipt-status" role="status">Ready. Receipt text is read on your device.</p><div class="receipt-actions">${button('Scan receipt','receipt-scan',true)}${button('Enter manually','receipt-skip')}</div>`);
    function draw() { $('receipt-scan-image').replaceChildren(scanCanvas()); }
    draw();
    $('receipt-rotate').onclick=()=>{session.rotation=(session.rotation+90)%360;draw();};
    dialog.querySelectorAll('[data-crop]').forEach(input=>input.oninput=()=>{session.crop[input.dataset.crop]=Number(input.value);draw();});
    $('receipt-scan').onclick=scan;
    $('receipt-skip').onclick=()=>{cancelScan();session.summary ||= {business:'',date:'',total:'',items:[],notes:'',source:'manual'};showEditor();};
  }
  function loadEngine() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    if (!engineLoading) engineLoading=new Promise((resolve,reject)=>{
      const script=document.createElement('script');script.src='https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/tesseract.min.js';
      const timer=setTimeout(()=>{script.remove();engineLoading=null;reject(new Error('Scanner download timed out. Check your connection or enter details manually.'));},20000);
      script.onload=()=>{clearTimeout(timer);resolve(window.Tesseract);};
      script.onerror=()=>{clearTimeout(timer);script.remove();engineLoading=null;reject(new Error('Scanner could not load. Check your connection or enter details manually.'));};
      document.head.append(script);
    });
    return engineLoading;
  }
  function cancelScan() { scanGeneration++;if(worker){worker.terminate().catch(()=>{});worker=null;} }
  async function scan() {
    const active=session, generation=++scanGeneration;
    let timer;
    try {
      ensureCurrent();
      const canvas=scanCanvas();
      $('receipt-scan-image').classList.add('scanning');
      $('receipt-scan').disabled=true;$('receipt-rotate').disabled=true;
      dialog.querySelectorAll('[data-crop]').forEach(input=>input.disabled=true);
      const report=text=>{if(generation===scanGeneration&&session===active&&$('receipt-status')) $('receipt-status').textContent=text;};
      report('Loading scanner…');
      const run=async()=>{
        const engine=await loadEngine();
        if(generation!==scanGeneration) return;
        const created=await engine.createWorker('eng',1,{
          workerPath:'https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/worker.min.js',
          logger:event=>report(event.status==='recognizing text' ? `Reading receipt… ${Math.round((event.progress||0)*100)}%` : 'Preparing scanner…')
        });
        if(generation!==scanGeneration){await created.terminate();return;}
        worker=created;
        const result=await created.recognize(canvas,{rotateAuto:true});
        return result?.data?.text || '';
      };
      const text=await Promise.race([run(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Scanning took too long. Try a clearer photo or enter the details manually.')),90000);})]);
      if(session!==active||generation!==scanGeneration) return;
      ensureCurrent();
      if(!text?.trim()) throw new Error('No readable text found. Try a clearer photo or enter the details manually.');
      session.summary=parseReceipt(text);session.rawText=text.slice(0,20000);
      showEditor();
    } catch(cause) {
      if(session===active&&generation===scanGeneration){showScan();error(cause.message);}
    } finally {clearTimeout(timer);if(generation===scanGeneration) cancelScan();}
  }
  function showEditor() {
    const summary=session.summary;
    show('Check receipt details', `<p>Review every field against the original. You can change anything the scanner has misread.</p>${session.photoId||session.original?button('View original photo','receipt-review-photo'):''}<label for="receipt-business">Business name</label><input id="receipt-business" maxlength="160" value="${escape(summary.business)}" autocomplete="organization"><div class="receipt-fields"><div><label for="receipt-date">Receipt date</label><input id="receipt-date" type="date" value="${escape(summary.date)}"></div><div><label for="receipt-total">Receipt total (AUD)</label><input id="receipt-total" type="number" min="0.01" max="999999999.99" step="0.01" inputmode="decimal" value="${escape(summary.total)}"></div></div><label for="receipt-items">Items / description (one per line)</label><textarea id="receipt-items" maxlength="12000" placeholder="Item description     $0.00">${escape((summary.items||[]).join('\n'))}</textarea><label for="receipt-notes">Your notes (optional)</label><textarea id="receipt-notes" maxlength="2000">${escape(summary.notes||'')}</textarea><label for="receipt-amount">Amount to deduct (AUD)</label><input id="receipt-amount" type="number" min="0.01" max="999999999.99" step="0.01" inputmode="decimal" value="${escape(session.amount ?? summary.total)}"><p>Use your chosen deduction amount if only part of the receipt belongs to the business. Saving a summary does not add a second deduction.</p>${session.rawText?`<details><summary>Scanned text</summary><pre style="white-space:pre-wrap;font-size:12px">${escape(session.rawText)}</pre></details>`:''}<div class="receipt-notice"><strong>${WARNING}</strong><p>${EXPLANATION}</p></div><p class="receipt-status" id="receipt-status" role="status"></p><div class="receipt-actions">${button('Continue','receipt-continue',true)}</div>`);
    const collect=()=>{
      session.summary={...summary,business:$('receipt-business').value.trim(),date:$('receipt-date').value,total:Number($('receipt-total').value),items:$('receipt-items').value.split('\n').map(line=>line.trim()).filter(Boolean).slice(0,100),notes:$('receipt-notes').value.trim()};
      session.amount=Number($('receipt-amount').value);
    };
    let previousTotal=$('receipt-total').value;
    $('receipt-total').oninput=()=>{if($('receipt-amount').value===previousTotal) $('receipt-amount').value=$('receipt-total').value;previousTotal=$('receipt-total').value;};
    $('receipt-review-photo')?.addEventListener('click',()=>{collect();showPhoto(showEditor);});
    $('receipt-continue').onclick=()=>{
      collect();
      try {
        ensureCurrent();
        const s=session.summary;
        if(!s.business||!/^\d{4}-\d{2}-\d{2}$/.test(s.date)||!Number.isFinite(s.total)||s.total<=0||s.total>999999999.99||!Number.isFinite(session.amount)||session.amount<=0||session.amount>999999999.99)
          throw new Error('Enter the business name, a valid date, receipt total and deduction amount before continuing.');
        const [year,month,day]=s.date.split('-');
        if(!validDate(year,month,day)) throw new Error('Check the receipt date.');
        const fy=Number(year)-(Number(month)<7?1:0);
        if(fy!==currentFYStart) throw new Error(`This date belongs to financial year ${fy}–${fy+1}. Close this receipt, select that financial year and add it there.`);
        showConfirmation();
      } catch(cause){error(cause.message);}
    };
  }
  function paper(summary) {
    return `<article class="receipt-paper"><div class="receipt-label">Receipt summary</div><h3>${escape(summary.business)}</h3><p>${escape(summary.date)}</p>${summary.items?.length?`<ul>${summary.items.map(item=>`<li>${escape(item)}</li>`).join('')}</ul>`:'<p>No item details added.</p>'}<div class="receipt-total"><span>Total · AUD</span><strong>${currency(summary.total)}</strong></div>${summary.notes?`<p style="margin-top:20px">${escape(summary.notes)}</p>`:''}<footer>Prepared in Simple Tax AU from user-reviewed details. This summary is separate from the original receipt.</footer></article>`;
  }
  function showConfirmation() {
    show('Your receipt summary', `${paper(session.summary)}<p style="margin-top:16px">Deduction to save: <strong>${currency(session.amount)}</strong> · ${currentFYStart}–${currentFYStart+1}</p><p class="receipt-status" id="receipt-status" role="status"></p><div class="receipt-actions">${button('Back to edit','receipt-edit-back')}${button('Save deduction','receipt-save',true)}</div>`);
    $('receipt-edit-back').onclick=showEditor;$('receipt-save').onclick=saveReceipt;
  }
  async function saveReceipt() {
    const active=session;
    let newPhotoId=null;
    try {
      ensureCurrent();$('receipt-save').disabled=true;
      if(session.entryId&&!existingEntry()) throw new Error('This deduction was removed or changed. Reopen it before saving.');
      if(session.original){newPhotoId=uid();await taxStore.photos.put(newPhotoId,session.original);}
      if(session!==active){if(newPhotoId)await taxStore.photos.remove(newPhotoId);return;}
      ensureCurrent();
      const entry=existingEntry() || {_deductionId:uid()};
      const receipt={summary:{...copy(session.summary),total:roundCurrency(session.summary.total),reviewedAt:new Date().toISOString()}};
      if(newPhotoId||session.photoId)receipt.photoId=newPhotoId||session.photoId;
      entry.receipt=receipt;entry.amount=clampMoney(session.amount);
      if(!session.entryId)entry.desc=`${session.summary.business} · ${session.summary.date}`;
      if(!session.entryId)deductions.push(entry);
      deductionLogPage=0;refreshLists();
      session.entryId=entry._deductionId;session.photoId=receipt.photoId;session.original=null;
      await showSaved();
    } catch(cause){
      if(session===active){error(cause.message);if($('receipt-save'))$('receipt-save').disabled=false;}
      if(newPhotoId&&session===active&&!existingEntry()?.receipt?.photoId) await taxStore.photos.remove(newPhotoId).catch(()=>{});
    }
  }
  async function showSaved(entry=existingEntry()) {
    if(!entry)return;
    const receipt=entry.receipt||{};
    session.summary=receipt.summary?copy(receipt.summary):null;session.photoId=receipt.photoId||null;session.amount=entry.amount;
    show('Receipt details', `${receipt.summary?paper(receipt.summary):'<p>No receipt summary saved. The deduction is still recorded.</p>'}<div class="receipt-actions">${receipt.photoId?button('View original photo','receipt-view-photo'):''}${button(receipt.summary?'Edit summary':'Create summary','receipt-edit-summary')}${receipt.summary?button('Download PDF','receipt-pdf'):''}</div><p class="receipt-status" id="receipt-status" role="status"></p><div class="receipt-actions">${receipt.photoId?button('Delete photo only','receipt-delete-photo'):''}${receipt.summary?button('Delete summary only','receipt-delete-summary'):''}${receipt.photoId&&receipt.summary?button('Delete both','receipt-delete-both'):''}</div><div class="receipt-actions">${button('Done','receipt-done',true)}</div>`);
    $('receipt-view-photo')?.addEventListener('click',()=>showPhoto(()=>showSaved()));
    $('receipt-edit-summary').onclick=()=>{session.summary ||= {business:'',date:'',total:entry.amount,items:[],notes:'',source:'manual'};showEditor();};
    $('receipt-pdf')?.addEventListener('click',()=>downloadPDF(receipt.summary).catch(cause=>error(cause.message)));
    ['photo','summary','both'].forEach(what=>{const control=$('receipt-delete-'+what);if(control){control.classList.add('receipt-delete');control.onclick=()=>deleteAttachment(what);}});
    $('receipt-done').onclick=()=>dialog.close();
    if(receipt.photoId)await updatePhotoStatus(receipt.photoId);
  }
  async function updatePhotoStatus(id) {
    const active=session;
    try {
      const text=await taxStore.photos.status(id);
      if(session!==active||!$('receipt-status'))return;
      $('receipt-status').textContent=text;
      if(text.includes('pending')){
        const retry=document.createElement('button');retry.className='receipt-button';retry.textContent='Retry backup';
        retry.onclick=async()=>{retry.disabled=true;try{await taxStore.photos.sync();await updatePhotoStatus(id);}catch(cause){if(session===active)error(cause.message);}};
        $('receipt-status').append(retry);
      }
    } catch(cause){if(session===active)error(cause.message);}
  }
  async function showPhoto(back) {
    const active=session;
    show('Original receipt', `${button('Back','receipt-photo-back')}<p class="receipt-status" id="receipt-status" role="status">Loading original…</p><div class="receipt-photo-viewport" id="receipt-original-view"></div><label for="receipt-zoom">Zoom</label><input id="receipt-zoom" type="range" min="100" max="300" step="10" value="100">`);
    $('receipt-photo-back').onclick=back;
    try {
      const blob=session.original||await taxStore.photos.get(session.photoId);
      if(session!==active||!$('receipt-original-view'))return;
      const image=new Image();image.alt='Original receipt photo';const url=URL.createObjectURL(blob);temporaryURLs.add(url);image.src=url;
      $('receipt-original-view').append(image);$('receipt-status').textContent='Original photo · use the zoom slider or pinch to inspect.';
      $('receipt-zoom').oninput=()=>image.style.width=$('receipt-zoom').value+'%';
    } catch(cause){if(session===active)error(cause.message);}
  }
  async function deleteAttachment(what) {
    const active=session;
    try {
      ensureCurrent();const entry=existingEntry();if(!entry)throw new Error('This deduction is no longer available.');
      if((what==='photo'||what==='both')&&entry.receipt?.photoId)await taxStore.photos.remove(entry.receipt.photoId);
      if(session!==active)return;ensureCurrent();
      const live=existingEntry();if(!live)throw new Error('This deduction is no longer available.');
      if(what==='photo'||what==='both')delete live.receipt.photoId;
      if(what==='summary'||what==='both')delete live.receipt.summary;
      if(!live.receipt.photoId&&!live.receipt.summary)delete live.receipt;
      refreshLists();
      if(!live.receipt){dialog.close();return;}
      await showSaved(live);
    } catch(cause){if(session===active)error(cause.message);}
  }

  // A small self-contained PDF writer embeds rendered summary pages. It does
  // not require a second CDN or a server, and includes all item/notes lines.
  async function downloadPDF(summary) {
    const pages=[];
    const makePage=()=>{const canvas=document.createElement('canvas');canvas.width=1190;canvas.height=1684;const ctx=canvas.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,1190,1684);ctx.fillStyle='#171717';return {canvas,ctx,y:110};};
    let page=makePage();
    function finish(){pages.push(page.canvas);page=makePage();}
    function line(text,size=24,bold=false){
      const ctx=page.ctx;ctx.font=`${bold?'600':'400'} ${size}px system-ui, sans-serif`;
      const paragraphs=String(text).split('\n');
      for(const paragraph of paragraphs){
        let part='';
        for(const char of paragraph){
          if(ctx.measureText(part+char).width>970){if(page.y>1500)finish();page.ctx.font=ctx.font;page.ctx.fillText(part,110,page.y);page.y+=size*1.5;part='';}
          part+=char;
        }
        if(page.y>1500)finish();page.ctx.font=ctx.font;page.ctx.fillText(part,110,page.y);page.y+=size*1.5;
      }
    }
    line('RECEIPT SUMMARY',19);page.y+=28;line(summary.business,40,true);line(summary.date,23);page.y+=35;
    for(const item of summary.items||[])line(item,24);
    page.y+=25;line('Total · AUD     '+currency(summary.total),32,true);
    if(summary.notes){page.y+=30;line(summary.notes,22);}
    page.y+=36;line('Prepared in Simple Tax AU from user-reviewed details.',18);line('This summary is separate from the original receipt.',18);pages.push(page.canvas);
    const encoder=new TextEncoder();const chunks=[];let length=0;const offsets=[0];
    const append=bytes=>{const data=typeof bytes==='string'?encoder.encode(bytes):bytes;chunks.push(data);length+=data.length;};
    const object=(number,body)=>{offsets[number]=length;append(`${number} 0 obj\n${body}\nendobj\n`);};
    append('%PDF-1.4\n');object(1,'<< /Type /Catalog /Pages 2 0 R >>');
    object(2,`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_,i)=>`${3+i*3} 0 R`).join(' ')}] >>`);
    for(let i=0;i<pages.length;i++){
      const n=3+i*3;const bytes=Uint8Array.from(atob(pages[i].toDataURL('image/jpeg',.94).split(',')[1]),char=>char.charCodeAt(0));
      object(n,`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Image ${n+2} 0 R >> >> /Contents ${n+1} 0 R >>`);
      const command='q 595 0 0 842 0 0 cm /Image Do Q';object(n+1,`<< /Length ${command.length} >>\nstream\n${command}\nendstream`);
      offsets[n+2]=length;append(`${n+2} 0 obj\n<< /Type /XObject /Subtype /Image /Width 1190 /Height 1684 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${bytes.length} >>\nstream\n`);append(bytes);append('\nendstream\nendobj\n');
    }
    const start=length;append(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);for(const offset of offsets.slice(1))append(String(offset).padStart(10,'0')+' 00000 n \n');append(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`);
    const url=URL.createObjectURL(new Blob(chunks,{type:'application/pdf'}));temporaryURLs.add(url);
    const anchor=document.createElement('a');anchor.href=url;anchor.download=`receipt-summary-${summary.date}.pdf`;anchor.className='receipt-button';anchor.textContent='Save PDF';
    const status=$('receipt-status');if(status){status.textContent='PDF ready. If the download does not start, use Save PDF. ';status.append(anchor);}else document.body.append(anchor);
    anchor.click();
  }

  window.decorateDeductionReceipt=(container,entry)=>{
    container.classList.add('receipt-card');
    const toolbar=document.createElement('div');toolbar.className='receipt-toolbar';
    const open=document.createElement('button');open.className='receipt-button';open.type='button';
    open.textContent=entry.receipt?.summary?'Receipt summary':entry.receipt?.photoId?'Receipt details':'+ Receipt';
    open.onclick=()=>{start(entry);if(entry.receipt)showSaved(entry);};
    toolbar.append(open);
    if(entry.receipt?.photoId){
      const photo=document.createElement('button');photo.type='button';photo.className='receipt-button receipt-photo-button';photo.setAttribute('aria-label','Enlarge original receipt photo');photo.textContent='Photo';
      photo.onclick=()=>{start(entry);showPhoto(()=>showSaved(entry));};toolbar.prepend(photo);
      taxStore.photos.get(entry.receipt.photoId).then(blob=>{
        if(!photo.isConnected)return;
        const url=URL.createObjectURL(blob);thumbnails.set(photo,url);const image=new Image();image.className='receipt-thumb';image.alt='Receipt thumbnail';image.src=url;photo.replaceChildren(image);
      }).catch(()=>{photo.title='Original unavailable offline. Tap to retry.';});
    }
    container.append(toolbar);
  };
  window.cleanReceiptThumbnails=()=>queueMicrotask(()=>{for(const [node,url]of thumbnails)if(!node.isConnected){URL.revokeObjectURL(url);thumbnails.delete(node);}});
  const entryActions=document.createElement('div');entryActions.className='receipt-entry';entryActions.innerHTML=button('Scan receipt','add-receipt')+'<small>Add a deduction with its receipt.</small>';
  document.querySelector('.entry-card').append(entryActions);$('add-receipt').onclick=()=>start();
  renderPreviews();
  // Deliberately expose only the pure parser for regression tests.
  window.lawnReceiptParser=parseReceipt;
})();
