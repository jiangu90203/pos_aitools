/* Route each uploaded file by its content, keeping validation in the existing parsers. */
const DocumentImport = (() => {
  const vendorTypes = {
    'hm-slip':['華茂','銷貨單'], 'hm-invoice':['華茂','發票'],
    'partner-slip':['拍檔','銷貨單'], 'partner-invoice':['拍檔','發票']
  };
  const options = {
    pos:'POS 即時庫存 Excel', sap:'SAP 資料庫 Excel', 'claim-excel':'請款單匯出 Excel', claim:'內部請款單 PDF',
    'hm-slip':'華茂銷貨單 PDF', 'hm-invoice':'華茂電子發票 PDF',
    'partner-slip':'拍檔出貨單 PDF', 'partner-invoice':'拍檔電子發票 PDF',
    work:'舊版案件備份 JSON'
  };
  const isWorkbook = type => type==='pos'||type==='sap';
  const isExcel = type => isWorkbook(type)||type==='claim-excel';
  const forFile = file => Object.entries(options).filter(([type]) =>
    /\.pdf$/i.test(file.name) ? type==='claim'||Object.hasOwn(vendorTypes,type) :
    /\.xlsx?$/i.test(file.name) ? isExcel(type) :
    /\.json$/i.test(file.name) ? type==='work' : false);
  function accept(mode) {
    if(!mode)return '.xlsx,.xls,.pdf,.json,application/pdf';
    if(isExcel(mode))return '.xlsx,.xls';
    return mode==='work'?'.json':'.pdf,application/pdf';
  }
  async function classify(file, mode='') {
    if(mode&&!forFile(file).some(([type])=>type===mode)) throw Error('檔案格式與指定類別不同。');
    if(/\.xlsx?$/i.test(file.name)){
      return mode?{type:mode==='claim-excel'?'claim':mode,data:await ImportIO.excel(file,mode)}:ImportIO.excel(file,'classify');
    }
    if(/\.json$/i.test(file.name))return {type:'work'};
    if(!/\.pdf$/i.test(file.name))throw Error('請選擇 PDF、Excel（.xlsx 或 .xls）或案件備份 JSON。');
    const pages=await readPdfRecords(file,(raw,_name,page,items)=>({raw,page,items}));
    const isClaim=InternalClaims.isInternalTitle(pages[0]?.raw);
    if(isClaim && mode && mode!=='claim')throw Error('這份 PDF 是內部請款單，請選「內部請款單 PDF」。');
    if(!isClaim&&pages.slice(1).some(page=>InternalClaims.isInternalTitle(page.raw))){
      throw Error('此 PDF 含內部請款單與其他頁面，請分成原始單據後再匯入。');
    }
    if(isClaim||mode==='claim')return {type:'claim',data:InternalClaims.fromPages(file,pages,mode==='claim')};
    const [vendor,kind]=vendorTypes[mode]||[];
    const records=VendorDocs.recordsFromPages(file,pages,vendor,kind,Boolean(mode));
    if(!records.some(record=>record.doc&&record.doc.key)){
      throw Error(records.find(record=>record.error)?.error.message||'缺少有效文件單號，請核對原始 PDF。');
    }
    return {type:'vendor',data:records};
  }
  const folderTypes = new Map([
    ['POS即時庫存','pos'], ['POS設備即時庫存','pos'], ['下單設備資料','pos'],
    ['SAP資料庫','sap'], ['SAP底表','sap'], ['內部請款單','claim'], ['內部請款單PDF','claim'],
    ['請款單匯出','claim-excel'], ['請款單EXCEL','claim-excel'], ['內部請款單EXCEL','claim-excel'],
    ['華茂銷貨單','hm-slip'], ['華茂發票','hm-invoice'], ['華茂電子發票','hm-invoice'],
    ['拍檔出貨單','partner-slip'], ['拍檔銷貨單','partner-slip'], ['拍檔發票','partner-invoice'],
    ['拍檔電子發票','partner-invoice']
  ]);
  function folderMode(relativePath) {
    const folders=relativePath.split('/').slice(0,-1).reverse()
      .map(segment=>segment.normalize('NFKC').replace(/\s+/g,'').toUpperCase());
    for(const [index,segment] of folders.entries()) {
      const mode=folderTypes.get(segment);
      if(mode)return mode;
      const group=folders.slice(index+1).find(name=>name==='華茂'||name==='拍檔');
      if(!group)continue;
      const prefix=group==='華茂'?'hm':'partner';
      if(['發票','電子發票'].includes(segment))return prefix+'-invoice';
      if(['銷貨單','出貨單'].includes(segment))return prefix+'-slip';
    }
    return '';
  }
  async function classifyWithPath(file, mode, relativePath='') {
    try {
      return await classify(file,mode);
    } catch(error) {
      const hint=!mode&&folderMode(relativePath);
      if(!hint||!forFile(file).some(([type])=>type===hint))throw error;
      return classify(file,hint);
    }
  }
  const hiddenName = name => name.startsWith('.')||name.startsWith('~$');
  function addFolderFile(result, file, relativePath) {
    if(relativePath.split('/').some(hiddenName)||!/\.(?:pdf|xlsx?)$/i.test(file.name)){
      result.skipped++;
      return;
    }
    result.files.push({file,relativePath});
  }
  function fromFolder(files) {
    const result={files:[],skipped:0,unreadable:0,hasFolders:true};
    for(const file of files)addFolderFile(result,file,file.webkitRelativePath||file.name);
    return result;
  }
  async function walkEntry(entry, parent, result) {
    const path=parent+entry.name;
    try {
      if(entry.isFile){
        const file=await new Promise((resolve,reject)=>entry.file(resolve,reject));
        addFolderFile(result,file,path);
        return;
      }
      if(!entry.isDirectory)return;
      if(hiddenName(entry.name)){result.skipped++;return;}
      const reader=entry.createReader();
      let children;
      // Some browsers return directory entries in batches of up to 100.
      do {
        children=await new Promise((resolve,reject)=>reader.readEntries(resolve,reject));
        for(const child of children)await walkEntry(child,path+'/',result);
      } while(children.length);
    } catch {
      result.unreadable++;
    }
  }
  async function walkHandle(handle, parent, result) {
    const path=parent+handle.name;
    try {
      if(handle.kind==='file'){
        addFolderFile(result,await handle.getFile(),path);
      } else if(handle.kind==='directory'){
        if(hiddenName(handle.name)){result.skipped++;return;}
        for await(const child of handle.values())await walkHandle(child,path+'/',result);
      }
    } catch {
      result.unreadable++;
    }
  }
  function snapshotDropItem(item) {
    const entry=item.webkitGetAsEntry?.()||item.getAsEntry?.();
    const file=entry?.isDirectory?null:item.getAsFile?.();
    const handle=!entry&&item.getAsFileSystemHandle?.().catch(()=>null);
    return {entry,file,handle};
  }
  async function fromDrop(transfer) {
    const result={files:[],skipped:0,unreadable:0,hasFolders:false};
    const files=Array.from(transfer.files||[]);
    // Read browser drag data while the drop event is still active.
    const items=Array.from(transfer.items||[]).filter(item=>item.kind==='file').map(snapshotDropItem);
    if(!items.length){
      result.files=files.map(file=>({file,relativePath:''}));
      return result;
    }
    for(const {entry,file,handle} of items){
      if(entry?.isDirectory){
        result.hasFolders=true;
        await walkEntry(entry,'',result);
      } else if(handle){
        try {
          const resolved=await handle;
          if(resolved?.kind==='directory'){
            result.hasFolders=true;
            await walkHandle(resolved,'',result);
          } else if(file){
            result.files.push({file,relativePath:''});
          } else if(resolved?.kind==='file'){
            result.files.push({file:await resolved.getFile(),relativePath:''});
          } else result.unreadable++;
        } catch {
          result.unreadable++;
        }
      } else if(file){
        result.files.push({file,relativePath:''});
      } else if(entry?.isFile){
        try {
          const value=await new Promise((resolve,reject)=>entry.file(resolve,reject));
          result.files.push({file:value,relativePath:''});
        } catch {
          result.unreadable++;
        }
      } else result.unreadable++;
    }
    if(result.hasFolders){
      const accepted=result.files.filter(({file})=>!/\.json$/i.test(file.name));
      result.skipped+=result.files.length-accepted.length;
      result.files=accepted;
    }
    return result;
  }
  return {classify,classifyWithPath,fromFolder,fromDrop,accept,isWorkbook,options};
})();
