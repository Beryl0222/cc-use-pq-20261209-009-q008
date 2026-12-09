import {createHash} from "node:crypto";
import {Problem,check,digest,type Line,type Source} from "./lines.js";
import {decimal,hex,key,label} from "./fields.js";

/**
 * 换台交接材料的行协议（与计量来件同样使用 UTF-8、LF/CRLF、制表符分隔、
 * 单行 4096 字节上限）。交接材料是独立的来件文件，分块读入由 LineReader
 * 保证逐字节稳定，重复材料由 HandoffRegister 按编号与语义去重。
 *
 * W：换台事件声明，给出两台位与两件样机在某一绝对时刻的物理交换边界。
 * U：开箱/安装记录，证明某时刻某样机在某台位开箱安装（交接锚点）。
 * X：线缆连接照片，除锚点字段外带照片原件的 SHA-256，供离线复核。
 */
export interface SwapDeclaration {
  kind:"swap";
  id:string;
  benchA:string;
  sampleA:string;
  benchB:string;
  sampleB:string;
  at:number;
  source:Source;
  semantic:string;
}

export interface HandoffEvidence {
  kind:"unbox"|"photo";
  id:string;
  swap:string;
  bench:string;
  specimen:string;
  at:number;
  text:string;
  photoSha256?:string;
  source:Source;
  semantic:string;
}

export type HandoffRecord=SwapDeclaration|HandoffEvidence;

export type HandoffInput=
  | {kind:"swap";id:string;benchA:string;sampleA:string;benchB:string;sampleB:string;at:number}
  | {kind:"unbox";id:string;swap:string;bench:string;specimen:string;at:number;text:string}
  | {kind:"photo";id:string;swap:string;bench:string;specimen:string;at:number;sha256:string;text:string};

function origin({body,...source}:Line):Source{
  return source;
}

function semanticOf(fields:string[]):string{
  return digest(fields.join("\t")+"\n");
}

export class HandoffBatches {
  constructor(private accept:(record:HandoffRecord)=>void){}

  push(line:Line){
    const columns=line.body.split("\t");
    const [type,...data]=columns;
    const at=line.from;
    if(type==="W"){
      check(columns.length===7,"columns",at,"换台记录字段数量错误");
      const [id,benchA,sampleA,benchB,sampleB,when]=data;
      const record:SwapDeclaration={
        kind:"swap",id:key(id,at),benchA:key(benchA,at),sampleA:key(sampleA,at),
        benchB:key(benchB,at),sampleB:key(sampleB,at),
        at:decimal(when,0,8_000_000_000_000,at),source:origin(line),semantic:""
      };
      record.semantic=semanticOf([type,id,benchA,sampleA,benchB,sampleB,when]);
      this.accept(record);
      return;
    }
    if(type==="U"){
      check(columns.length===7,"columns",at,"开箱记录字段数量错误");
      const [id,swap,bench,specimen,when,document]=data;
      const record:HandoffEvidence={
        kind:"unbox",id:key(id,at),swap:key(swap,at),bench:key(bench,at),specimen:key(specimen,at),
        at:decimal(when,0,8_000_000_000_000,at),text:label(document,at,120),
        source:origin(line),semantic:""
      };
      record.semantic=semanticOf([type,id,swap,bench,specimen,when,document]);
      this.accept(record);
      return;
    }
    if(type==="X"){
      check(columns.length===8,"columns",at,"线缆连接照片记录字段数量错误");
      const [id,swap,bench,specimen,when,photoDigest,caption]=data;
      const record:HandoffEvidence={
        kind:"photo",id:key(id,at),swap:key(swap,at),bench:key(bench,at),specimen:key(specimen,at),
        at:decimal(when,0,8_000_000_000_000,at),text:label(caption,at,120),
        photoSha256:hex(photoDigest,at),source:origin(line),semantic:""
      };
      record.semantic=semanticOf([type,id,swap,bench,specimen,when,photoDigest,caption]);
      this.accept(record);
      return;
    }
    throw new Problem("record_type",at,"未知交接材料类型");
  }
}

/** 把结构化交接材料编码为正式来件字节（供转换、测试与合成例子使用）。 */
export function encodeHandoff(inputs:HandoffInput[],newline="\n"):Buffer{
  const lines=inputs.map(row=>{
    if(row.kind==="swap"){
      return ["W",row.id,row.benchA,row.sampleA,row.benchB,row.sampleB,String(row.at)].join("\t");
    }
    if(row.kind==="unbox"){
      return ["U",row.id,row.swap,row.bench,row.specimen,String(row.at),row.text].join("\t");
    }
    return ["X",row.id,row.swap,row.bench,row.specimen,String(row.at),row.sha256,row.text].join("\t");
  });
  check(lines.length,"handoff_empty",0,"交接材料不能为空");
  return Buffer.from(lines.join(newline)+newline,"utf-8");
}

export function photoDigest(bytes:Uint8Array):string{
  return createHash("sha256").update(bytes).digest("hex");
}
