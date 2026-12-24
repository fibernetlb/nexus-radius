// The browser handles a narrow XLSX subset. No workbook data goes to a conversion service.
const fileLimit=24*1024*1024,xmlLimit=96*1024*1024,cellLimit=1100000;
const maxRows=10001,maxCols=32,maxSheets=8;
const ns='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const xml='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true});
const invalid='Use an unmodified .xlsx template with the original sheets and headings.';
const tooBig='Workbook too large. Use at most 10,000 clients, 32 columns per sheet and a 24 MB file.';
function requireValue(ok,message=invalid){if(!ok)throw Error(message);}

const crcTable=Uint32Array.from({length:256},(_,n)=>{
  for(let i=0;i<8;i++)n=(n>>>1)^((n&1)?0xedb88320:0);
  return n;
});
function crc32(bytes){
  let n=0xffffffff;
  for(let i=0;i<bytes.length;i++)n=(n>>>8)^crcTable[(n^bytes[i])&255];
  return (n^0xffffffff)>>>0;
}

// Standard ZIP32 with raw DEFLATE. Emit local and central headers from the same metadata.
async function zip(parts){
  const body=[],directory=[];
  let offset=0,centralSize=0;
  for(const [path,data] of parts){
    const name=encoder.encode(path),sum=crc32(data);
    const stream=new Blob([data]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const packed=new Uint8Array(await new Response(stream).arrayBuffer());
    const local=new DataView(new ArrayBuffer(30)),central=new DataView(new ArrayBuffer(46));
    local.setUint32(0,0x04034b50,true);local.setUint16(4,20,true);local.setUint16(8,8,true);
    local.setUint16(12,33,true); // Fixed DOS date 1980-01-01.
    local.setUint32(14,sum,true);local.setUint32(18,packed.length,true);local.setUint32(22,data.length,true);
    local.setUint16(26,name.length,true);
    central.setUint32(0,0x02014b50,true);central.setUint16(4,20,true);central.setUint32(42,offset,true);
    new Uint8Array(central.buffer,6,26).set(new Uint8Array(local.buffer,4));
    body.push(local.buffer,name,packed);directory.push(central.buffer,name);
    offset+=30+name.length+packed.length;centralSize+=46+name.length;
    requireValue(offset+centralSize+22<=fileLimit,tooBig);
  }
  const end=new DataView(new ArrayBuffer(22));
  end.setUint32(0,0x06054b50,true);end.setUint16(8,parts.length,true);end.setUint16(10,parts.length,true);
  end.setUint32(12,centralSize,true);end.setUint32(16,offset,true);
  return new Uint8Array(await new Blob([...body,...directory,end.buffer]).arrayBuffer());
}

function columnName(i){
  return (i>=26?'A':'')+String.fromCharCode(65+i%26);
}
function escapeXml(text){
  requireValue(text.length<=32767&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(text),'A cell contains unsupported characters or is too long.');
  return text.replace(/_(?=x[0-9a-fA-F]{4}_)/g,'_x005F_').replaceAll('&','&amp;')
    .replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll('\r','&#13;');
}
const colors=['215AAF','59687D','08796E'];
const styles=`<styleSheet xmlns="${ns}">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
<fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${colors.map(rgb=>`<fill><patternFill patternType="solid"><fgColor rgb="FF${rgb}"/><bgColor indexed="64"/></patternFill></fill>`).join('')}</fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="8"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
${colors.map((_,i)=>`<xf numFmtId="49" fontId="1" fillId="${i+2}" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" indent="1" horizontal="left"/></xf>`).join('')}
<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyProtection="1"><protection locked="0"/></xf><xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

function sheetXml({rows,brand,identity=[],shareCharts=false,trafficDays=0,widths=[],header=true,amounts=false,fullPrecision=false,percentages=[],readOnly=[],addOnly=[],unlocked=[]},budget){
  requireValue(Array.isArray(rows)&&rows.length>0&&rows.length<=(amounts?80003:maxRows),tooBig);
  const n=rows.reduce((n,row)=>Math.max(n,row.length),0);
  requireValue(n>0&&n<=maxCols&&(budget.cells-=rows.length*n)>=0,tooBig);
  const offset=(brand?1:0)+identity.length;
  const range='A1:'+columnName(n-1)+(rows.length+offset);
  const cols=Array.from({length:n},(_,c)=>{
    const width=Number(widths[c])||Math.min(50,Math.max(18,String(rows[0][c]??'').length+8));
    return `<col min="${c+1}" max="${c+1}" width="${Math.min(100,Math.max(8,width))}" customWidth="1" style="1"/>`;
  });
  const parts=[`<worksheet xmlns="${ns}"><dimension ref="${range}"/><sheetViews><sheetView workbookViewId="0">`,
    offset?'<pane ySplit="'+(offset+1)+'" topLeftCell="A'+(offset+2)+'" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A'+(offset+2)+'" sqref="A'+(offset+2)+'"/>':header?'<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/>':'',
    '</sheetView></sheetViews><sheetFormatPr defaultRowHeight="17"/><cols>',cols.join(''),'</cols><sheetData>'];
  if(brand)parts.push('<row r="1" ht="52" customHeight="1"/>');
  const merges=[];
  identity.forEach(([label,value],index)=>{
    const r=index+(brand?2:1);
    parts.push('<row r="'+r+'" ht="20" customHeight="1"><c r="A'+r+'" s="2" t="inlineStr"><is><t>'+escapeXml(label)+'</t></is></c>'+
      '<c r="B'+r+'" s="1" t="inlineStr"><is><t>'+escapeXml(String(value))+'</t></is></c></row>');
    merges.push('<mergeCell ref="B'+r+':'+columnName(n-1)+r+'"/>');
  });
  let length=0;
  rows.forEach((row,i)=>{
    const title=header&&i===0;
    i+=offset;
    let line=`<row r="${i+1}"${title?' ht="27" customHeight="1"':''}>`;
    row.forEach((value,c)=>{
      if(amounts&&!title&&typeof value==='number'){
        requireValue(Number.isFinite(value),'Invalid accounting amount.');
        const percent=percentages.includes(c);
        line+='<c r="'+columnName(c)+(i+1)+'" s="'+(percent?7:fullPrecision?0:6)+'"><v>'+(percent||fullPrecision?value:value.toFixed(2))+'</v></c>';
        return;
      }
      const writable=!title&&unlocked.includes(c);
      if(value==null||value===''){
        if(writable)line+=`<c r="${columnName(c)}${i+1}" s="5"/>`;
        return;
      }
      const style=title?(readOnly.includes(c)?3:addOnly.includes(c)?4:2):writable?5:1;
      // Literal inline strings protect identifiers, leading zeros and values beginning with "=".
      line+=`<c r="${columnName(c)}${i+1}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(String(value))}</t></is></c>`;
    });
    parts.push(line+'</row>');
    requireValue((length+=line.length)<=budget.bytes,tooBig);
  });
  // Optional worksheet protection prevents accidental edits. Identifiers and
  // revisions must still be checked independently of any spreadsheet styles.
  parts.push('</sheetData>',unlocked.length?'<sheetProtection sheet="1" autoFilter="0"/>':'',
    header?`<autoFilter ref="${range.replace('A1:','A'+(offset+1)+':')}"/>`:'',merges.length?'<mergeCells count="'+merges.length+'">'+merges.join('')+'</mergeCells>':'',(shareCharts||trafficDays||brand)?`<drawing xmlns:r="${rel}" r:id="rId1"/>`:'','</worksheet>');
  return parts.join('');
}

// Native Excel clustered bars. Cell references and caches use the same summary rows.
function addCharts(add,relations,summary,sheets){
  const offset=(summary.brand?1:0)+(summary.identity?.length||0);
  const drawing='http://schemas.openxmlformats.org/drawingml/2006';
  const days=summary.trafficDays;
  if(days)requireValue(summary.name==='Daily traffic'&&Number.isInteger(days)&&days>=1&&days<=366&&summary.rows.length===days+5);
  const rows=summary.rows.slice(1,days?days+1:undefined);
  const specs=days?[['Daily traffic (GB)']]:[['Income',4,8],['Expenses',5,11],['Closing balance',6,14]];
  const anchors=[],links=[];
  let types='<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>';
  function reference(col,numeric){
    const type=numeric?'num':'str',letter=columnName(col);
    const points=rows.map((row,i)=>row[col]==null?'':`<c:pt idx="${i}"><c:v>${escapeXml(String(row[col]))}</c:v></c:pt>`).join('');
    return `<c:${type}Ref><c:f>'${days?'Daily traffic':'Summary'}'!$${letter}$${2+offset}:$${letter}$${rows.length+1+offset}</c:f><c:${type}Cache>${numeric?'<c:formatCode>#,##0.00</c:formatCode>':''}<c:ptCount val="${rows.length}"/>${points}</c:${type}Cache></c:${type}Ref>`;
  }
  function series(index,col,color,label){
    return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:tx><c:v>${escapeXml(label)}</c:v></c:tx>
      <c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr>
      <c:invertIfNegative val="0"/><c:cat>${reference(0,false)}</c:cat><c:val>${reference(col,true)}</c:val></c:ser>`;
  }
  specs.forEach(([name,current,prior],i)=>{
    const id=i+1,title=escapeXml(name+' - '+(days?rows[0][0]+' to '+rows.at(-1)[0]:rows[0][2]));
    const path='charts/chart'+id+'.xml';
    links.push(['chart','../'+path]);
    types+='<Override PartName="/xl/'+path+'" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>';
    add('xl/'+path,`<c:chartSpace xmlns:c="${drawing}/chart" xmlns:a="${drawing}/main"><c:chart>
      <c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1400" b="1"/><a:t>${title}</a:t></a:r></a:p></c:rich></c:tx></c:title>
      <c:plotArea><c:layout/><c:barChart><c:barDir val="${days?'col':'bar'}"/><c:grouping val="clustered"/><c:varyColors val="0"/>
      ${days?['29292D','109C83','FF8015','5384EF'].map((color,index)=>series(index,index+1,color,summary.rows[0][index+1])).join(''):`${series(0,current,'F97316','Selected: '+rows[0][1])}${series(1,prior,'3874BC','Comparison: '+rows[0][7])}
      <c:dLbls><c:numFmt formatCode="#,##0.00" sourceLinked="0"/><c:dLblPos val="outEnd"/><c:showVal val="1"/></c:dLbls>`}
      <c:gapWidth val="75"/><c:overlap val="-10"/><c:axId val="1"/><c:axId val="2"/></c:barChart>
      <c:catAx><c:axId val="1"/><c:scaling><c:orientation val="${days?'minMax':'maxMin'}"/></c:scaling><c:axPos val="${days?'b':'l'}"/><c:tickLblPos val="low"/><c:crossAx val="2"/><c:crosses val="autoZero"/></c:catAx>
      <c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="${days?'l':'b'}"/><c:majorGridlines/><c:numFmt formatCode="${days?'General':'#,##0'}" sourceLinked="0"/><c:crossAx val="1"/><c:crosses val="${days?'autoZero':'max'}"/><c:crossBetween val="between"/></c:valAx>
      </c:plotArea><c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend><c:plotVisOnly val="0"/></c:chart></c:chartSpace>`);
    anchors.push(`<xdr:oneCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${days?summary.rows.length+1+offset:6+i*17}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>
      <xdr:ext cx="7620000" cy="3333750"/><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${id}" name="${title}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>
      <xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${drawing}/chart"><c:chart r:id="rId${id}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:oneCellAnchor>`);
  });
  if(summary.brand){
    const picture='<xdr:oneCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>45000</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>45000</xdr:rowOff></xdr:from>'+
      '<xdr:ext cx="4286250" cy="571500"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="9" name="Company" descr="'+escapeXml(summary.brand.name)+'"/><xdr:cNvPicPr/></xdr:nvPicPr>'+
      '<xdr:blipFill><a:blip r:embed="rIdIMAGE"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor>';
    const image=['image','../media/company.jpg'];
    add('xl/media/company.jpg',summary.brand.bytes);
    types+='<Override PartName="/xl/media/company.jpg" ContentType="image/jpeg"/>';
    links.push(image);
    anchors.push(picture.replace('rIdIMAGE','rId'+links.length));
    if(sheets[1]?.brand){
      types+='<Override PartName="/xl/drawings/drawing2.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>';
      add('xl/worksheets/_rels/sheet2.xml.rels',relations([['drawing','../drawings/drawing2.xml']]));
      add('xl/drawings/drawing2.xml','<xdr:wsDr xmlns:xdr="'+drawing+'/spreadsheetDrawing" xmlns:a="'+drawing+'/main" xmlns:r="'+rel+'">'+picture.replace('rIdIMAGE','rId1')+'</xdr:wsDr>');
      add('xl/drawings/_rels/drawing2.xml.rels',relations([image]));
    }
  }
  add('xl/worksheets/_rels/sheet1.xml.rels',relations([['drawing','../drawings/drawing1.xml']]));
  add('xl/drawings/drawing1.xml',`<xdr:wsDr xmlns:xdr="${drawing}/spreadsheetDrawing" xmlns:a="${drawing}/main" xmlns:c="${drawing}/chart" xmlns:r="${rel}">${anchors.join('')}</xdr:wsDr>`);
  add('xl/drawings/_rels/drawing1.xml.rels',relations(links));
  return types;
}

export async function writeXlsx(sheets){
  requireValue(Array.isArray(sheets)&&sheets.length>0&&sheets.length<=maxSheets);
  requireValue(typeof CompressionStream==='function','Use an up-to-date browser to download Excel files.');
  const parts=[],budget={cells:cellLimit,bytes:xmlLimit},names=new Set();
  function add(path,data){
    const bytes=data instanceof Uint8Array?data:encoder.encode(xml+data);
    requireValue((budget.bytes-=bytes.length)>=0,tooBig);
    parts.push([path,bytes]);
  }
  const relations=items=>`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([type,path],i)=>`<Relationship Id="rId${i+1}" Type="${rel}/${type}" Target="${path}"/>`).join('')}</Relationships>`;
  const sheetsXml=sheets.map((s,i)=>{
    requireValue(typeof s.name==='string'&&s.name.length>0&&s.name.length<=31&&!/[\\/?:*\[\]]/.test(s.name)&&!names.has(s.name.toLowerCase()));
    names.add(s.name.toLowerCase());
    add(`xl/worksheets/sheet${i+1}.xml`,sheetXml(s,budget));
    return `<sheet name="${escapeXml(s.name)}" sheetId="${i+1}" r:id="rId${i+1}"/>`;
  });
  add('_rels/.rels',relations([['officeDocument','xl/workbook.xml']]));
  add('xl/workbook.xml',`<workbook xmlns="${ns}" xmlns:r="${rel}"><bookViews><workbookView activeTab="0"/></bookViews><sheets>${sheetsXml.join('')}</sheets></workbook>`);
  add('xl/_rels/workbook.xml.rels',relations([...sheets.map((_,i)=>['worksheet',`worksheets/sheet${i+1}.xml`]),['styles','styles.xml']]));
  add('xl/styles.xml',styles);
  const overrides=[['workbook.xml','sheet.main'],['styles.xml','styles'],...sheets.map((_,i)=>[`worksheets/sheet${i+1}.xml`,'worksheet'])];
  const chartTypes=(sheets[0].shareCharts||sheets[0].trafficDays)?addCharts(add,relations,sheets[0],sheets):'';
  add('[Content_Types].xml',`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.map(([path,type])=>`<Override PartName="/xl/${path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${type}+xml"/>`).join('')}${chartTypes}</Types>`);
  return zip(parts);
}

// Only workbook parts are supported. Never unpack to disk, resolve external targets or trust claimed sizes.
const partPath=/^(?:\[Content_Types\]\.xml|_rels\/\.rels|docProps\/(?:app|core|custom)\.xml|xl\/(?:_rels\/workbook\.xml\.rels|(?:workbook|styles|sharedStrings|theme\/theme\d+|worksheets\/sheet\d+)\.xml))$/;
const unsupported='Use a plain .xlsx workbook without macros, links, embedded objects or encryption.';
function archive(bytes){
  requireValue(bytes instanceof Uint8Array&&bytes.length>=22);
  requireValue(bytes.length<=fileLimit,tooBig);
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const u16=i=>view.getUint16(i,true),u32=i=>view.getUint32(i,true);
  const end=bytes.length-22,count=u16(end+10),central=u32(end+16);
  requireValue(u32(end)===0x06054b50&&!u32(end+4)&&count===u16(end+8)&&count<=40&&
    !u16(end+20)&&central+u32(end+12)===end,unsupported);
  let offset=central,total=0;
  const files=new Map(),ranges=[];
  for(let i=0;i<count;i++){
    requireValue(offset+46<=end&&u32(offset)===0x02014b50&&!u16(offset+34));
    const nameLength=u16(offset+28),name=decoder.decode(bytes.subarray(offset+46,offset+46+nameLength));
    const local=u32(offset+42),flags=u16(offset+8),method=u16(offset+10);
    const crc=u32(offset+16),packed=u32(offset+20),size=u32(offset+24);
    requireValue(!(flags&~0x080e)&&(method===0||method===8)&&partPath.test(name)&&!files.has(name),unsupported);
    requireValue((total+=size)<=xmlLimit,tooBig);
    requireValue(local+30<=central&&u32(local)===0x04034b50&&u16(local+6)===flags&&u16(local+8)===method&&
      u16(local+26)===nameLength&&decoder.decode(bytes.subarray(local+30,local+30+nameLength))===name);
    const start=local+30+nameLength+u16(local+28);
    requireValue(start+packed<=central&&(method!==0||packed===size));
    ranges.push([local,start+packed]);
    files.set(name,{method,crc,size,compressed:bytes.subarray(start,start+packed)});
    offset+=46+nameLength+u16(offset+30)+u16(offset+32);
  }
  requireValue(offset===end);
  ranges.sort((a,b)=>a[0]-b[0]);
  requireValue(ranges.every(([start],i)=>i===0?start===0:start>=ranges[i-1][1]));
  return files;
}

async function inflate(entry){
  requireValue(entry);
  let data=entry.compressed;
  if(entry.method===8){
    const stream=new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const reader=stream.getReader();
    data=new Uint8Array(entry.size);
    let offset=0;
    try{
      for(;;){
        const {value,done}=await reader.read();
        if(done)break;
        requireValue(offset+value.length<=data.length,tooBig);
        data.set(value,offset);offset+=value.length;
      }
      requireValue(offset===data.length);
    }finally{await reader.cancel().catch(()=>{});}
  }
  requireValue(crc32(data)===entry.crc);
  return decoder.decode(data);
}

async function parse(entry,root){
  const text=await inflate(entry);
  requireValue(!/<!\s*(?:DOCTYPE|ENTITY)|<\?xml-stylesheet/i.test(text),unsupported);
  // Bound DOM nodes before materializing an XML tree. Parse only one worksheet at a time.
  let count=0;
  const maxTags=root==='worksheet'?2000000:root==='sst'?2800000:120000;
  for(let i=text.indexOf('<');i>=0;i=text.indexOf('<',i+1))requireValue(++count<=maxTags,tooBig);
  const doc=new DOMParser().parseFromString(text,'application/xml');
  requireValue(doc.documentElement.localName===root&&!doc.getElementsByTagNameNS('*','parsererror').length);
  return doc.documentElement;
}

const descendants=(element,tag)=>element.getElementsByTagNameNS('*',tag);
function direct(parent,tag){
  for(let i=0;i<parent.children.length;i++){
    const child=parent.children[i];
    if(child.localName===tag)return child;
  }
}
function plainText(holder){
  if(!holder)return '';
  let text='';
  for(const node of holder.children){
    if(node.localName==='t')text+=node.textContent;
    if(node.localName==='r')text+=direct(node,'t')?.textContent??'';
  }
  // Excel escapes literal hexadecimal sequences using _x005F_ before the remaining characters.
  const value=text.replace(/_x([0-9a-fA-F]{4})_/g,(_,hex)=>String.fromCharCode(parseInt(hex,16)));
  requireValue(value.length<=32767&&!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value),'Check cells for unsupported characters or excessive length.');
  return value;
}

async function sharedStrings(entry){
  if(!entry)return [];
  const root=await parse(entry,'sst');
  requireValue(root.childElementCount<=cellLimit,tooBig);
  const list=[];
  for(const item of root.children){
    requireValue(item.localName==='si');
    list.push(plainText(item));
  }
  return list;
}

function cellValue(cell,strings,textOnly){
  const type=cell.getAttribute('t')||'n';
  if(type==='inlineStr')return plainText(direct(cell,'is'));
  const value=direct(cell,'v')?.textContent??'';
  if(value==='')return '';
  if(type==='s'){
    requireValue(/^\d+$/.test(value)&&Number(value)<strings.length);
    return strings[Number(value)];
  }
  requireValue(!textOnly,'Use text cells only. Re-enter numeric values as text to preserve any leading zeros.');
  requireValue(type==='n'&&/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?$/.test(value)&&value.length<=128,
    'Use plain text or numbers in client cells. Remove errors, formulas, dates and checkboxes.');
  return value;
}

async function worksheet(entry,strings,budget,textOnly){
  const root=await parse(entry,'worksheet'),data=direct(root,'sheetData');
  requireValue(data&&root.namespaceURI===ns);
  for(const tag of ['f','formula','formula1','formula2','hyperlink','oleObject','mergeCell'])
    requireValue(!descendants(root,tag).length,'Use plain cells only. Remove formulas, links and merged cells before uploading.');
  const rows=[];
  let width=0;
  for(const row of data.children){
    const index=Number(row.getAttribute('r')??rows.length+1);
    requireValue(row.localName==='row'&&Number.isInteger(index)&&index>rows.length);
    requireValue(index<=maxRows,tooBig);
    while(rows.length<index)rows.push([]);
    const record=rows[index-1];
    for(const cell of row.children){
      requireValue(cell.localName==='c');
      const ref=cell.getAttribute('r');
      let col=record.length;
      if(ref!==null){
        const match=/^([A-Z]{1,3})([1-9]\d*)$/.exec(ref);
        requireValue(match&&Number(match[2])===index);
        col=0;
        for(const letter of match[1])col=col*26+letter.charCodeAt(0)-64;
        col--;
      }
      requireValue(col>=record.length);
      requireValue(col<maxCols,tooBig);
      while(record.length<col)record.push('');
      const strict=textOnly==='ppp'?index===1||!rows[0].includes('Username')||!rows[0].includes('Password')||
        ['Username','Password'].includes(rows[0][col]):textOnly;
      const value=cellValue(cell,strings,strict);
      requireValue((budget.chars-=value.length)>=0,tooBig);
      record.push(value);
    }
    width=Math.max(width,record.length);
  }
  requireValue((budget.cells-=rows.length*width)>=0,tooBig);
  for(const row of rows)while(row.length<width)row.push('');
  return rows;
}

async function bookSheets(files){
  const types=await parse(files.get('[Content_Types].xml'),'Types');
  let xlsx=false;
  for(const node of types.children){
    const type=node.getAttribute('ContentType')??'';
    requireValue(!/macro|vba|activex|oleobject|externallink/i.test(type),unsupported);
    if(node.getAttribute('PartName')==='/xl/workbook.xml')
      xlsx=type==='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
  }
  requireValue(xlsx,unsupported);
  const targets=new Map();
  for(const key of ['_rels/.rels','xl/_rels/workbook.xml.rels']){
    const rels=await parse(files.get(key),'Relationships');
    for(const node of rels.children){
      const id=node.getAttribute('Id'),target=node.getAttribute('Target')??'';
      requireValue(node.localName==='Relationship'&&(!node.hasAttribute('TargetMode')||node.getAttribute('TargetMode')==='Internal')&&
        target&&!/[:\\]|\.\.|^\/\//.test(target),unsupported);
      if(key==='_rels/.rels')continue;
      requireValue(id&&!targets.has(id));
      const path=target.startsWith('/')?target.slice(1):'xl/'+target;
      if(node.getAttribute('Type')===rel+'/worksheet'){
        requireValue(/^xl\/worksheets\/sheet\d+\.xml$/.test(path)&&files.has(path));
        targets.set(id,path);
      }
    }
  }
  const book=await parse(files.get('xl/workbook.xml'),'workbook'),sheets=direct(book,'sheets');
  requireValue(book.namespaceURI===ns&&sheets&&sheets.childElementCount>0&&sheets.childElementCount<=maxSheets);
  requireValue(!descendants(book,'externalReference').length,unsupported);
  for(const node of descendants(book,'definedName')){
    requireValue(/^_xlnm\.(?:_FilterDatabase|Print_Area|Print_Titles)$/.test(node.getAttribute('name'))&&
      !/[\[\]()=|]/.test(node.textContent),unsupported);
  }
  requireValue(!['1','true'].includes(direct(book,'workbookPr')?.getAttribute('date1904')),unsupported);
  const names=new Set(),paths=new Set(),entries=[];
  for(const sheet of sheets.children){
    const name=sheet.getAttribute('name'),path=targets.get(sheet.getAttributeNS(rel,'id'));
    requireValue(sheet.localName==='sheet'&&name&&name.length<=31&&path&&!names.has(name.toLowerCase())&&!paths.has(path));
    names.add(name.toLowerCase());paths.add(path);
    entries.push({name,path});
  }
  requireValue(paths.size===[...files.keys()].filter(p=>p.startsWith('xl/worksheets/')).length);
  return entries;
}

export async function readXlsx(bytes,{textOnly=false}={}){
  requireValue(typeof DOMParser==='function'&&typeof DecompressionStream==='function','Use an up-to-date browser to upload Excel files.');
  try{
    const files=archive(bytes),sheets=await bookSheets(files);
    const strings=await sharedStrings(files.get('xl/sharedStrings.xml'));
    const result=[],budget={cells:cellLimit,chars:xmlLimit};
    for(const {name,path} of sheets){
      result.push({name,rows:await worksheet(files.get(path),strings,budget,textOnly)});
    }
    return result;
  }catch(error){
    if(error?.constructor===Error)throw error;
    throw Error(invalid);
  }
}
