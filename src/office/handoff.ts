import {createHash} from "node:crypto";
import {LineReader,Problem,check,maxFile,type Line,type Source} from "../tape/lines.js";
import {decimal,hex,key,list,number,object} from "../tape/fields.js";
import {HandoffBatches,type HandoffRecord} from "../tape/handoff.js";
import {type Registry} from "../lab/registry.js";
import {safeOpen,same} from "./intake.js";

export interface FileTag {
  index:number;
  bytes:number;
  sha256:string;
}

export interface MaterialFile {
  index:number;
  bytes:number;
  sha256:string;
  peakLine:number;
  error:{code:string;at:number;message:string}|null;
}

export interface HandoffReceipt {
  key:string;
  kind:HandoffRecord["kind"];
  id:string;
  status:"accepted"|"duplicate";
  from:number;
  to:number;
  line:number;
  source:Source;
  file:FileTag;
  original?:Source;
}

export interface HandoffIngestResult {
  register:HandoffRegister;
  files:MaterialFile[];
  error:{code:string;at:number;message:string}|null;
}

export interface HandoffSummary {
  files:MaterialFile[];
  records:{swap:number;unbox:number;photo:number;total:number};
  receipts:number;
  duplicates:number;
  orphanEvidence:number;
  error:HandoffIngestResult["error"];
}

/**
 * 交接材料登记册。多个来件文件（两边材料、分块投递、迟到补送）可依次并入
 * 同一册；同一材料编号与同一语义重复出现只记 duplicate 回执，编号相同而
 * 内容不同按冲突拒绝。行坐标按文件序号命名空间保存。
 */
export class HandoffRegister {
  private unique=new Map<string,HandoffRecord>();
  private recordFile=new Map<string,FileTag>();
  private receiptsList:HandoffReceipt[]=[];
  private lineIndex=new Map<string,Source>();
  readonly files:FileTag[]=[];

  constructor(readonly registry:Registry){}

  private refs(record:HandoffRecord){
    const roster=this.registry.roster();
    const benches=new Set(roster.benches.map(row=>row.id));
    const samples=new Set(roster.samples.map(row=>row.id));
    const at=record.source.from;
    if(record.kind==="swap"){
      check(benches.has(record.benchA)&&benches.has(record.benchB),"handoff_ref",at,"换台记录引用未知台位");
      check(samples.has(record.sampleA)&&samples.has(record.sampleB),"handoff_ref",at,"换台记录引用未知样机");
      check(record.benchA!==record.benchB,"swap_bench",at,"换台必须涉及两个不同台位");
      check(record.sampleA!==record.sampleB,"swap_sample",at,"换台必须涉及两件不同样机");
    }else{
      check(benches.has(record.bench),"handoff_ref",at,"交接材料引用未知台位");
      check(samples.has(record.specimen),"handoff_ref",at,"交接材料引用未知样机");
    }
  }

  submit(record:HandoffRecord,file:FileTag){
    this.refs(record);
    const key=record.kind+":"+record.id;
    const prior=this.unique.get(key);
    if(prior){
      check(prior.semantic===record.semantic,"handoff_conflict",record.source.from,
        "同一交接材料编号对应了不同内容");
      this.receiptsList.push({key,kind:record.kind,id:record.id,status:"duplicate",
        from:record.source.from,to:record.source.to,line:record.source.line,source:record.source,
        file,original:prior.source});
      return;
    }
    this.unique.set(key,record);
    this.recordFile.set(key,file);
    this.receiptsList.push({key,kind:record.kind,id:record.id,status:"accepted",
      from:record.source.from,to:record.source.to,line:record.source.line,source:record.source,file});
    this.lineIndex.set(`${file.index}:${record.source.from}`,record.source);
  }

  records():HandoffRecord[]{return [...this.unique.values()];}

  history():HandoffReceipt[]{return [...this.receiptsList];}

  fileOf(key:string):FileTag|undefined{return this.recordFile.get(key);}

  source(fileIndex:number,from:number):Source|undefined{
    return this.lineIndex.get(`${fileIndex}:${from}`);
  }

  summary():HandoffSummary{
    const records={swap:0,unbox:0,photo:0,total:0};
    const swapIds=new Set<string>();
    for(const record of this.unique.values()){
      records[record.kind]++;
      records.total++;
      if(record.kind==="swap") swapIds.add(record.id);
    }
    const orphanEvidence=[...this.unique.values()]
      .filter((r):r is HandoffRecord&{kind:"unbox"|"photo"}=>r.kind!=="swap"&&!swapIds.has(r.swap)).length;
    return {
      files:this.files.map(tag=>({index:tag.index,bytes:tag.bytes,sha256:tag.sha256,peakLine:0,error:null})),
      records,receipts:this.receiptsList.length,
      duplicates:this.receiptsList.filter(row=>row.status==="duplicate").length,
      orphanEvidence,error:null
    };
  }
}

export async function ingestHandoffFile(
  path:string,
  registry:Registry,
  chunk=8192,
  register=new HandoffRegister(registry),
  diagnostic=false,
  index=register.files.length
):Promise<MaterialFile>{
  const width=number(chunk,1,262_144);
  const handle=await safeOpen(path);
  const tag:FileTag={index,bytes:0,sha256:""};
  let error:MaterialFile["error"]=null;
  let peakLine=0;
  try{
    const before=await handle.stat();
    check(before.isFile()&&before.size<=maxFile,"input_size",0,"交接材料须为不超过容量的普通文件");
    const reader=new LineReader();
    const batches=new HandoffBatches(record=>register.submit(record,tag));
    const hash=createHash("sha256");
    const buffer=Buffer.alloc(width);
    let offset=0;
    function report(reason:unknown){
      if(!diagnostic||!(reason instanceof Problem)) throw reason;
      error={code:reason.code,at:reason.at,message:reason.message};
    }
    for(;;){
      const {bytesRead}=await handle.read(buffer,0,buffer.length,offset);
      if(!bytesRead) break;
      offset+=bytesRead;
      check(offset<=maxFile,"input_size",offset,"交接材料增长超过容量");
      const piece=buffer.subarray(0,bytesRead);
      hash.update(piece);
      if(!error){
        try{
          reader.push(piece,line=>batches.push(line));
        }catch(reason){
          report(reason);
        }
      }
    }
    if(!error){
      try{
        reader.finish();
      }catch(reason){
        report(reason);
      }
    }
    peakLine=reader.peakLine;
    const after=await handle.stat();
    check(same(before,after,offset),"input_changed",offset,"读取交接材料期间文件发生变化");
    tag.bytes=offset;
    tag.sha256=hash.digest("hex");
    register.files.push(tag);
    return {index,bytes:offset,sha256:tag.sha256,peakLine,error};
  }finally{
    await handle.close();
  }
}

export async function ingestHandoffs(
  paths:string[],
  registry:Registry,
  chunk=8192,
  diagnostic=false
):Promise<HandoffIngestResult>{
  check(paths.length>0,"handoff_missing",0,"需要至少一份交接材料来件");
  const register=new HandoffRegister(registry);
  const files:MaterialFile[]=[];
  let error:HandoffIngestResult["error"]=null;
  for(let i=0;i<paths.length;i++){
    const file=await ingestHandoffFile(paths[i]!,registry,chunk,register,diagnostic,i);
    files.push(file);
    if(file.error&&!error) error=file.error;
  }
  return {register,files,error};
}

interface LineQuery{from:number;to:number;bodyTo:number;line:number;sha256:string}
interface PhotoQuery{id:string;path:string}

function lineQuery(raw:unknown,fileSize:number):LineQuery{
  const row=object(raw,["from","to","bodyTo","line","sha256"]);
  const from=number(row.from,0,fileSize);
  const to=number(row.to,from+2,fileSize);
  check(to-from<=4096+1,"range",from,"交接行超出单行容量");
  return {from,to,bodyTo:number(row.bodyTo,from+1,to-1),line:number(row.line,1,40_960_000),sha256:hex(row.sha256,from)};
}

const photoLimit=64*1024*1024;

async function readWhole(path:string,limit:number):Promise<Buffer>{
  const handle=await safeOpen(path);
  try{
    const before=await handle.stat();
    check(before.isFile()&&before.size<=limit,"photo_size",0,"照片原件须为容量受限的普通文件");
    const data=Buffer.alloc(before.size);
    let position=0;
    while(position<data.length){
      const {bytesRead}=await handle.read(data,position,data.length-position,position);
      if(!bytesRead) break;
      position+=bytesRead;
    }
    const after=await handle.stat();
    check(same(before,after,position),"photo_changed",position,"复核照片期间文件发生变化");
    return data.subarray(0,position) as Buffer;
  }finally{
    await handle.close();
  }
}

export interface HandoffEvidenceResult{
  lines:Array<{source:Source;body:string}>;
  photos:Array<{id:string;bytes:number;sha256:string;expected:string;verified:true}>;
}

/**
 * 离线复核交接材料：行范围必须与登记册已收语义及绝对字节坐标一致，
 * 照片原件的 SHA-256 必须与 X 记录中登记的摘要一致。
 */
export async function confirmHandoffEvidence(
  path:string,
  register:HandoffRegister,
  file:MaterialFile,
  request:unknown
):Promise<HandoffEvidenceResult>{
  check(request!==null&&typeof request==="object"&&!Array.isArray(request),"object",0,"证据请求须是对象");
  const row=request as Record<string,unknown>;
  const linesRaw=Array.isArray(row.lines)?row.lines:[];
  const photosRaw=Array.isArray(row.photos)?row.photos:[];
  const queries=list(linesRaw,200).map(raw=>lineQuery(raw,file.bytes));
  const photoQueries=list(photosRaw,200).map(raw=>{
    const item=object(raw,["id","path"]);
    return {id:key(item.id),path:String(item.path)} as PhotoQuery;
  });
  const fileHandle=await safeOpen(path);
  const lines:HandoffEvidenceResult["lines"]=[];
  try{
    const before=await fileHandle.stat();
    check(before.isFile()&&before.size===file.bytes,"proof_size",0,"交接原件与已接收长度不一致");
    for(const query of queries){
      const saved=register.source(file.index,query.from);
      check(saved&&saved.to===query.to&&saved.bodyTo===query.bodyTo&&saved.line===query.line&&saved.sha256===query.sha256,
        "proof_unknown",query.from,"该范围并非交接登记册已登记的原文");
      const bytes=Buffer.alloc(query.to-query.from);
      let used=0;
      while(used<bytes.length){
        const {bytesRead}=await fileHandle.read(bytes,used,bytes.length-used,query.from+used);
        check(bytesRead,"proof_short",query.from,"交接原件已被截短");
        used+=bytesRead;
      }
      const reader=new LineReader();
      const parsed:Line[]=[];
      reader.push(bytes,line=>parsed.push(line));
      reader.finish();
      const [one]=parsed;
      check(parsed.length===1&&one&&one.sha256===query.sha256&&one.bodyTo+query.from===query.bodyTo,
        "proof_mismatch",query.from,"交接原件该行已变化");
      lines.push({source:saved,body:one.body});
    }
    check(same(before,await fileHandle.stat(),file.bytes),"proof_changed",0,"复核交接材料过程中内容发生变化");
  }finally{
    await fileHandle.close();
  }
  const photos:HandoffEvidenceResult["photos"]=[];
  for(const query of photoQueries){
    const record=register.records().find(r=>r.kind==="photo"&&r.id===query.id);
    check(record&&record.kind==="photo"&&record.photoSha256,"photo_unknown",0,"没有已登记的线缆照片 "+query.id);
    const bytes=await readWhole(query.path,photoLimit);
    const actual=createHash("sha256").update(bytes).digest("hex");
    check(actual===record.photoSha256,"photo_digest",record.source.from,"照片原件与登记摘要不一致");
    photos.push({id:query.id,bytes:bytes.length,sha256:actual,expected:record.photoSha256,verified:true});
  }
  return {lines,photos};
}
