/* Route each uploaded file by its content, keeping validation in the existing parsers. */
const DocumentImport = (() => {
  const vendorTypes = {
    'hm-slip':['華茂','銷貨單'], 'hm-invoice':['華茂','發票'],
    'partner-slip':['拍檔','銷貨單'], 'partner-invoice':['拍檔','發票']
  };
  const options = {
    pos:'POS 即時庫存 Excel', sap:'SAP 資料庫 Excel', claim:'內部請款單 PDF',
    'hm-slip':'華茂銷貨單 PDF', 'hm-invoice':'華茂電子發票 PDF',
    'partner-slip':'拍檔出貨單 PDF', 'partner-invoice':'拍檔電子發票 PDF',
    work:'舊版案件備份 JSON'
  };
  const isWorkbook = type => type==='pos'||type==='sap';
  const forFile = file => Object.entries(options).filter(([type]) =>
    /\.pdf$/i.test(file.name) ? type==='claim'||Object.hasOwn(vendorTypes,type) :
    /\.xlsx?$/i.test(file.name) ? isWorkbook(type) :
    /\.json$/i.test(file.name) ? type==='work' : false);
  function accept(mode) {
    if(!mode)return '.xlsx,.xls,.pdf,.json,application/pdf';
    if(isWorkbook(mode))return '.xlsx,.xls';
    return mode==='work'?'.json':'.pdf,application/pdf';
  }
  async function classify(file, mode='') {
    if(mode&&!forFile(file).some(([type])=>type===mode)) throw Error('檔案格式與指定類別不同。');
    if(/\.xlsx?$/i.test(file.name)){
      return mode?{type:mode,data:await ImportIO.excel(file,mode)}:ImportIO.excel(file,'classify');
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
  return {classify,accept,isWorkbook,options};
})();
