/* Internal expense requests are separate from supplier invoices. */
const InternalClaims = (() => {
  const compact = value => clean(value).normalize('NFKC').replace(/\s/g, '');
  const supplierIds = {'27632985': '華茂', '83008274': '拍檔'};
  const paper = '發票紙捲';
  const printers = new Set(['EPSON發票機', 'WIFI發票機(M303)', 'P8802']);
  const invoiceNo = value => compact(value).replace(/[-‐‑–—]/g, '').toUpperCase();
  const requestNo = value => {
    const no=normalizeRequestNo(value);
    return /^(?:\d{4}[/-]\d{1,2}[/-]\d{1,2}(?:\s*\d{2}:\d{2}(?::\d{2})?)?|\d{5}(?:\.\d+)?)$/.test(no)?'':no;
  };
  const fullName = value => norm(value).replace(/台/g, '臺');
  function money(value) {
    const raw = compact(value).replace(/^(?:NT\$|TWD|\$)/i, '');
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(raw)) return null;
    const cents = Math.round(Number(raw.replace(/,/g, '')) * 100);
    return Number.isSafeInteger(cents) ? cents : null;
  }
  function parseDescription(value) {
    const match = /^(華茂(?:資訊(?:股份有限公司)?)?|拍檔(?:亞太(?:股份有限公司)?)?)出貨(.+?)至(.+)$/.exec(compact(value));
    if (!match) return null;
    const items = new Map();
    for (const label of match[2].split('+')) {
      const part = /^(.+?)\*([1-9]\d{0,5})(?:台|支|個|組|捲|件|套)?$/.exec(label);
      if (!part) return null;
      const item = standardItem(part[1]);
      if (!item) return null;
      items.set(item, (items.get(item) || 0) + Number(part[2]));
    }
    return {items, merchant: fullName(match[3]), vendor:match[1].slice(0,2)};
  }
  function dateTime(value, date1904=false) {
    if(typeof value==='number'){
      const serial=value+(date1904?1462:0);
      if(!Number.isFinite(serial)||serial<61||serial>=2958466)return null;
      const date=new Date(Date.UTC(1899,11,30)+Math.floor(serial)*86400000);
      return {day:date.toISOString().slice(0,10),serial};
    }
    const match = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2})(?: (\d{2}):(\d{2}):(\d{2}))?$/.exec(clean(value));
    if (!match) return null;
    try {
      const day = Cases.date(match[1]);
      const time = match.slice(2).map(n => Number(n || 0));
      if (time.some((n, i) => n >= (i ? 60 : 24))) return null;
      const [y,m,d] = day.split('-').map(Number);
      const serial = (Date.UTC(y,m-1,d,...time) - Date.UTC(1899,11,30)) / 86400000;
      return {day, serial};
    } catch { return null; }
  }
  function readPage(items) {
    const rows = VendorDocs.textRows(items);
    const join = cells => cells.map(cell => cell.text).join('');
    const lines = rows.map(row => clean(row.map(cell => cell.text).join(' ')));
    const headerIndex = rows.findIndex(row => /^項目費用說明費用申請內容含稅金額發票號碼\/收據備註$/.test(compact(join(row))));
    const details = [], subtotals = [];
    if (headerIndex >= 0) {
      const header = rows[headerIndex];
      const starts = ['項目','費用說明','費用申請內容','含稅金額','發票號碼','備註']
        .map(label => header.find(cell => compact(cell.text).startsWith(label))?.x);
      if (starts.some((x, i) => !Number.isFinite(x) || i && x <= starts[i-1])) {
        throw Error('請款明細表欄位位置無法辨識。');
      }
      let current;
      for (const row of rows.slice(headerIndex + 1)) {
        const text = compact(join(row));
        if (/附件檔名/.test(text)) break;
        if (/^含稅金額(?:小計|合計)/.test(text)) {
          if (/\([A-Z]{3}\)/i.test(text) && !/\((?:TWD|NTD)\)/i.test(text)) {
            throw Error('請款單幣別與 SAP 新台幣欄位不符。');
          }
          const amount = money(join(row.filter(cell => cell.x >= starts[3] - 2)));
          if (amount === null) throw Error('請款單的小計金額無法辨識。');
          subtotals.push(amount);
          current = null;
          continue;
        }
        const columns = starts.map((start, i) => join(row.filter(cell =>
          cell.x >= start - 2 && (i === starts.length - 1 || cell.x < starts[i+1] - 2))));
        if (/^\d+$/.test(compact(columns[0]))) {
          current = {number:Number(compact(columns[0])), code:columns[1], content:columns[2],
            gross:money(columns[3]), no:invoiceNo(columns[4]), memo:columns[5]};
          details.push(current);
        } else if (current) {
          if (columns[0] || columns[3] || columns[4]) throw Error('請款明細有未識別的項次、金額或發票號碼。');
          current.code += columns[1];
          current.content += columns[2];
          current.memo += columns[5];
        }
      }
    }
    return {lines, details, subtotals, hasTable:headerIndex >= 0};
  }
  function isInternalTitle(text) {
    return compact(text).includes('順立智慧股份有限公司請款單');
  }
  function fromPages(file, pdfPages, manual=false) {
    if (!manual && !isInternalTitle(pdfPages[0]?.raw)) throw Error('請選擇內部系統匯出的順立智慧請款單 PDF。');
    const pages = pdfPages.map(page => readPage(page.items));
    const firstPage = pages[0]?.lines || [];
    const header = firstPage.filter(line => /申請單編號|付款對象|審核狀態|供應商統一編號/.test(line)).join(' ');
    const pr = header.match(/申請單編號\s*[:：]?\s*(PR\d{11})(?!\d)/i)?.[1].toUpperCase();
    const submitted = dateTime(header.match(/申請日期\s*[:：]?\s*(\d{4}[-/]\d{2}[-/]\d{2}(?:\s+\d{2}:\d{2}:\d{2})?)/)?.[1]);
    const taxId = header.match(/供應商統一編號\s*[:：]?\s*(\d{8})(?!\d)/)?.[1];
    const payee = clean(header.match(/付款對象\s*[:：]?\s*(.+?)(?=\s+列印人|$)/)?.[1]);
    const status = clean(header.match(/審核狀態\s*[:：]?\s*(.+?)(?=\s+申請日期|$)/)?.[1]);
    const vendor = supplierIds[taxId];
    if (!pr || !submitted || !payee || !status) throw Error('請款單缺少有效的申請單號、申請日期、付款對象或審核狀態。');
    if (!vendor || ![vendor, OrderSettings.vendorDefaults(vendor).sapName, OrderSettings.vendorDefaults(vendor).sapName + '股份有限公司']
      .some(name => compact(name) === compact(payee))) throw Error('請款單的付款對象與供應商統編無法核對。');
    if (/作廢|取消|駁回|退回|拒絕|未送|草稿/.test(status)) throw Error('審核狀態為「'+status+'」，請確認正式請款單。');
    const pagesWithTables=pages.filter(page => page.hasTable);
    const details = pagesWithTables.flatMap(page => page.details);
    const anItem = detail => detail.gross !== null && /^[A-Z]{2}\d{8}$/.test(detail.no) &&
      /^\d{3,8}/.test(compact(detail.code)) && detail.content;
    if (!details.length || !details.every(anItem) || new Set(details.map(detail => detail.number)).size !== details.length) {
      throw Error('請款明細缺少必要欄位，或項次重複。請使用可選取文字的原始 PDF。');
    }
    const sum = rows => rows.reduce((n, detail) => n + detail.gross, 0);
    const subtotals = pagesWithTables.flatMap(page => page.subtotals);
    const pageTotalsMatch = pagesWithTables.every(page => page.subtotals.length === 1 && page.subtotals[0] === sum(page.details));
    if (!subtotals.length || subtotals.at(-1) !== sum(details) && !pageTotalsMatch) {
      throw Error('請款單的含稅明細加總與小計不同，請核對 PDF。');
    }
    return details.map(detail => ({...detail, pr, submitted, vendor, status, source:file.name,
      expense:compact(detail.code)==='1301'?'1301 商品存貨':clean(detail.code),
      description:clean(detail.memo || detail.content)}));
  }
  const requiredHeaders=['請款單號','建檔日期','費用項目','供應商統一編號','摘要說明',
    '憑證文件號碼','憑證日期','幣值','金額'];
  function claimSheets(wb) {
    const matches=[];
    for(const name of wb.SheetNames){
      const sheet=wb.Sheets[name];
      if(!sheet?.['!ref'])continue;
      const range=XLSX.utils.decode_range(sheet['!ref']);
      const limited={s:{...range.s,c:0},e:{...range.e,r:Math.min(range.e.r,range.s.r+14),c:Math.min(127,range.e.c)}};
      const headers=XLSX.utils.sheet_to_json(sheet,{header:1,range:limited,defval:'',blankrows:true,raw:true});
      const offset=headers.findIndex(row=>requiredHeaders.every(field=>row.some(cell=>compact(cell)===field)));
      if(offset>=0)matches.push({name,sheet,range,columns:headers[offset].map(compact),headerRow:range.s.r+offset});
    }
    return matches;
  }
  function fromWorkbook(wb, source) {
    const sheets=claimSheets(wb);
    if(!sheets.length)throw Error('找不到請款單 Excel 表頭。請使用內部系統「請款單匯出」。');
    const claims=[];
    const date1904=Boolean(wb.Workbook?.WBProps?.date1904);
    for(const {name,sheet,range,columns,headerRow} of sheets){
      const available=columns.filter(Boolean);
      if(new Set(available).size!==available.length)throw Error('請款單 Excel 有重複表頭，請核對工作表。');
      const fields=new Map(columns.map((field,index)=>[field,index]));
      const rows=XLSX.utils.sheet_to_json(sheet,{header:1,raw:true,defval:'',blankrows:true,
        range:{s:{r:headerRow+1,c:0},e:{...range.e,c:columns.length-1}}});
      for(const [index,row] of rows.entries()){
        const get=field=>row[fields.get(field)];
        if(['請款單號','憑證文件號碼','摘要說明','金額'].every(field=>!clean(get(field))))continue;
        const sourceRow=headerRow+index+2;
        const pr=requestNo(get('請款單號'));
        const no=invoiceNo(get('憑證文件號碼'));
        const taxId=compact(get('供應商統一編號'));
        const vendor=supplierIds[taxId]||'';
        const submitted=dateTime(get('建檔日期'),date1904);
        const voucher=dateTime(get('憑證日期'),date1904);
        const gross=money(get('金額'));
        const net=money(get('金額(未稅)'));
        const localAmount=get('台幣金額');
        const expense=clean(get('費用項目'));
        const content=clean(get('摘要說明'));
        const currency=compact(get('幣值')).toUpperCase();
        let issue='';
        if(!/^[A-Z]{2}\d{8}$/.test(no)||!/^PR\d{11}$/.test(pr)||!submitted||!voucher||!content||!/^\d{3,8}/.test(expense))
          issue='請款單號、憑證、日期、費用項目或摘要欄位缺漏或格式不符。';
        else if(!vendor)issue='供應商統編 '+(taxId||'（空白）')+' 不在設備請款比對範圍。';
        else if(!['TWD','NTD','台幣','臺幣','新台幣','新臺幣'].includes(currency))issue='請款幣別與 SAP 新台幣欄位不符。';
        else if(gross===null||clean(get('金額(未稅)'))&&(net===null||net>gross)||
          clean(localAmount)&&money(localAmount)!==gross)issue='請款金額缺漏，或未稅、含稅與台幣金額不一致。';
        claims.push({pr,no,vendor,taxId,submitted,voucher,gross,code:expense,expense,content,description:content,
          format:'excel',source,sourceSheet:name,sourceRow,issue});
      }
    }
    if(!claims.length)throw Error('請款單 Excel 沒有明細。');
    return claims;
  }
  const keyOf = claim => JSON.stringify([claim.pr,claim.no]);
  function signature(claim) {
    return JSON.stringify([keyOf(claim),claim.format==='excel'?null:claim.number??null,claim.vendor,claim.gross,claim.submitted?.serial??null,claim.voucher?.day??'',
      compact(claim.expense),compact(claim.content),compact(claim.description),claim.taxId||'',claim.issue||'']);
  }
  function combineClaims(current, incoming) {
    const unique=new Map([...current,...incoming].map(claim=>[signature(claim),claim]));
    const byKey=new Map();
    for(const claim of unique.values()){
      const key=keyOf(claim);
      if(!byKey.has(key))byKey.set(key,[]);
      byKey.get(key).push(claim);
    }
    return [...byKey.values()].flatMap(group=>{
      const excel=group.filter(claim=>claim.format==='excel'&&!claim.issue);
      if(excel.length!==1)return group;
      const [primary]=excel;
      return group.filter(claim=>claim.format==='excel'||claim.issue||claim.vendor!==primary.vendor||
        claim.gross!==primary.gross||claim.submitted.day!==primary.submitted.day||
        compact(claim.code).match(/^\d+/)?.[0]!==compact(primary.code).match(/^\d+/)?.[0]||
        compact(claim.content)!==compact(primary.content));
    });
  }
  const groupKey = row => JSON.stringify([Cases.quoteKey(row[2]), norm(row[1])]);
  function rowVendor(row) {
    const supplier = Cases.vendors.find(vendor => {
      const {code, sapName} = OrderSettings.vendor(vendor);
      return code && norm(row[20]) === norm(code) || sapName &&
        [vendor, sapName, sapName+'股份有限公司'].some(name => norm(row[21]) === norm(name));
    });
    return supplier || (!has(row[20]) && !has(row[21]) ? vendorForItem(row[13]) : '');
  }
  const qty = row => /^\d+$/.test(clean(row[15])) ? Number(row[15]) : 0;
  const has = value => clean(value) !== '';
  function reconcile(claim, group, hasAnchor) {
    const desc = parseDescription(claim.content);
    if (desc && desc.vendor!==claim.vendor) return {reason:'請款內容與付款供應商不一致。'};
    const charges = group.filter(({row}) => rowVendor(row)===claim.vendor && (desc?
      desc.items.has(standardItem(row[13])) : requestNo(row[22])===claim.pr || invoiceNo(row[24])===claim.no));
    if (desc && charges.some(({row}) => fullName(row[7]) !== desc.merchant)) return {reason:'商家名稱與請款內容不符。'};
    if (!desc && !hasAnchor) return {reason:'無法從請款內容辨識商家與設備，請先在 SAP 填入請款單號或憑證。'};
    if (desc) {
      for (const [item, quantity] of desc.items) {
        if (charges.filter(({row}) => standardItem(row[13]) === item).reduce((n, {row}) => n + qty(row), 0) !== quantity) {
          return {reason:'設備品項或數量與 SAP 不符。'};
        }
      }
    }
    if (!charges.length || charges.some(({row}) => !qty(row))) return {reason:'找不到可確認的採購設備列。'};
    // A free roll can share the voucher with its printer, but cannot receive the requested total.
    const giftQty = charges.filter(({row}) => printers.has(standardItem(row[13]))).reduce((n, {row}) => n + qty(row) * 2, 0);
    const competingPrinters = group.some(({row}) => printers.has(standardItem(row[13])) && !charges.some(entry => entry.row === row));
    const gifts = giftQty && !desc?.items.has(paper) ? group.filter(({row}) => {
      const prices=[row[14],row[16],row[18],row[19]].filter(has).map(money);
      const monetaryTag=has(row[17])&&money(row[17])!==0;
      return standardItem(row[13])===paper && qty(row)>0 && !monetaryTag && prices.length &&
        prices.every(price => price===0) && (!desc || fullName(row[7])===desc.merchant) &&
        (!competingPrinters || requestNo(row[22])===claim.pr || invoiceNo(row[24])===claim.no);
    }) : [];
    if (gifts.reduce((n, {row}) => n + qty(row), 0) > giftQty) return {reason:'贈品紙捲數量超出對應發票機的數量，請核對。'};
    const targets = [...charges,...gifts];
    if (targets.some(({row}) => requestNo(row[22]) && requestNo(row[22])!==claim.pr ||
      invoiceNo(row[24]) && invoiceNo(row[24])!==claim.no)) return {reason:'SAP 已有不同的請款單號或憑證。'};
    if (targets.some(({row}) => has(row[26]) &&
      (typeof row[26]==='number' ? Math.floor(row[26])!==Math.floor(claim.submitted.serial) :
        dateTime(row[26])?.day!==claim.submitted.day))) return {reason:'SAP 已有不同或無法辨識的請款日期。'};
    if (claim.voucher&&targets.some(({row})=>has(row[25])&&dateTime(row[25])?.day!==claim.voucher.day)) {
      return {reason:'SAP 已有不同或無法辨識的憑證日期。'};
    }
    if (targets.some(({row}) => has(row[27]) && compact(row[27]).match(/^\d+/)?.[0] !== compact(claim.code).match(/^\d+/)?.[0])) {
      return {reason:'SAP 已有不同的費用科目。'};
    }
    const targetIndices = new Set(targets.map(entry=>entry.index));
    if(group.some(({row,index})=>!targetIndices.has(index) && invoiceNo(row[24])===claim.no &&
      has(row[17]) && money(row[17])!==0)) return {reason:'同一憑證已有請款金額在其他設備列。'};
    const totals = targets.filter(({row}) => has(row[17]) && money(row[17])!==0);
    if (totals.length > 1 || totals.some(({row}) => money(row[17]) !== claim.gross)) {
      return {reason:'SAP 請款總金額與請款單不符，或金額已出現在多列。'};
    }
    const costs = charges.map(({row}) => money(row[18]));
    if (costs.every(value => value!==null) && costs.reduce((sum, value, i) => sum+value*qty(charges[i].row),0)!==claim.gross) {
      return {reason:'SAP 採購金額 × 數量與請款單含稅金額不同。'};
    }
    return {targets, totalIndex:(totals[0] || charges[0]).index};
  }
  function plan(sap, claims) {
    if (!sap) return {results:claims.map(claim=>({claim, reason:claim.issue||'請先匯入 SAP 資料庫。'})), rows:[], matchedRows:[], vendorByRow:new Map()};
    const groups = new Map();
    const anchors = new Map();
    const indexAnchor = (value, key) => {
      if (!value) return;
      if (!anchors.has(value)) anchors.set(value,new Set());
      anchors.get(value).add(key);
    };
    sap.rows.forEach((row,index) => {
      const key = groupKey(row);
      if (!groups.has(key)) groups.set(key,[]);
      groups.get(key).push({row,index,sourceRow:sap.rowNumbers?sap.rowNumbers[index]:index+2});
      const pr=requestNo(row[22]), no=invoiceNo(row[24]);
      indexAnchor(pr && 'pr:'+pr,key);
      indexAnchor(no && 'no:'+no,key);
    });
    const counts = new Map();
    for (const claim of claims) {
      const k=keyOf(claim);
      counts.set(k,(counts.get(k)||0)+1);
    }
    const results = claims.map(claim => {
      if(claim.issue)return {claim,reason:claim.issue};
      if(counts.get(keyOf(claim))>1)return {claim,reason:'同一請款單與憑證有不同內容。'};
      const prHits = anchors.get('pr:'+claim.pr) || new Set();
      const noHits = anchors.get('no:'+claim.no) || new Set();
      const keys = new Set([...prHits,...noHits]);
      const desc = parseDescription(claim.content);
      if (noHits.size>1) return {claim,reason:'此發票號碼已出現在多張 SAP 報價，請核對歸屬。'};
      if (prHits.size && noHits.size && ![...prHits].some(key => noHits.has(key))) {
        return {claim,reason:'請款單號與發票號碼指向不同的 SAP 報價。'};
      }
      const candidates = keys.size ? [...keys].filter(key=>!noHits.size||noHits.has(key)) :
        desc ? [...groups.keys()].filter(key => groups.get(key).some(({row}) => fullName(row[7])===desc.merchant)) : [];
      const checked = candidates.map(key => reconcile(claim,groups.get(key),keys.size>0));
      const valid = checked.filter(match => match.targets);
      if (valid.length !== 1) return {claim,reason:valid.length?'符合多張報價單，請先確認 SAP 請款單號或憑證。':
        (checked.length===1?checked[0].reason:'沒有找到可確認的 SAP 明細。')};
      return {claim,...valid[0]};
    });
    const uses = new Map(), invoiceUses = new Map();
    for (const result of results) {
      if (!result.targets) continue;
      const key=result.claim.vendor+':'+result.claim.no;
      invoiceUses.set(key,(invoiceUses.get(key)||0)+1);
      for (const {index} of result.targets) uses.set(index,(uses.get(index)||0)+1);
    }
    const rows = sap.rows.slice(), matched = new Set(), vendorByRow = new Map();
    for (const result of results) {
      if (!result.targets) continue;
      const {claim,targets,totalIndex} = result;
      const duplicateTarget=targets.some(({index}) => uses.get(index)>1);
      if (duplicateTarget || invoiceUses.get(claim.vendor+':'+claim.no)>1) {
        result.reason=duplicateTarget?'多筆請款指向同一個 SAP 明細列。':'多筆匯入明細使用同一張發票，請核對金額分配。';
        delete result.targets;
        continue;
      }
      for (const {row,index} of targets) {
        const copy=row.slice();
        while(copy.length<Cases.sapHeaders.length)copy.push(null);
        if (index===totalIndex && (!has(copy[17]) || money(copy[17])===0)) copy[17]=claim.gross/100;
        if (!has(copy[22]) || !requestNo(copy[22])) copy[22]=claim.pr;
        if (!has(copy[24])) copy[24]=claim.no;
        if (!has(copy[25])&&claim.voucher) copy[25]=Math.floor(claim.voucher.serial);
        if (!has(copy[26])) copy[26]=claim.submitted.serial;
        if (!has(copy[27])) copy[27]=claim.expense;
        if (!has(copy[28])) copy[28]=claim.description;
        else if(sap.generated&&claim.format==='excel'&&!clean(copy[28]).split('\n').includes(claim.description))
          copy[28]=claim.description+'\n'+copy[28];
        rows[index]=copy;
        matched.add(index);
        vendorByRow.set(copy,claim.vendor);
      }
    }
    return {rows, results, matchedRows:[...matched].sort((a,b)=>a-b).map(index=>rows[index]),vendorByRow};
  }
  async function read(file) {
    const pages = await readPdfRecords(file, (raw,_name,page,items)=>({raw,page,items}));
    return fromPages(file,pages);
  }
  return {read, isInternalTitle, fromPages, fromWorkbook, hasWorkbook:wb=>claimSheets(wb).length>0, plan, signature, combineClaims};
})();
