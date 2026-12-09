import {digest,check} from "../tape/lines.js";
import {compare,object,hex} from "../tape/fields.js";
import type {Source} from "../tape/lines.js";
import type {Ingested} from "./intake.js";
import {type FileTag,type HandoffRegister} from "./handoff.js";
import {type HandoffEvidence,type SwapDeclaration} from "../tape/handoff.js";
import {type Result} from "../lab/ledger.js";
import {verify} from "./reports.js";

/**
 * 换台认定：把带原台位标签的录入试验，与离线登记确认的交接材料对照，
 * 在严格证据门槛下把试验关联到物理上确实被测的样机。
 *
 * 门槛（全部满足才作认定）：
 * 1. 换台涉及的两个台位，各自在交接边界前后都有开箱记录或线缆照片证明，
 *    且证明中的样机与交换方向一致；
 * 2. 试验的全部读数时间落在同一段连接期内，没有跨过交接边界
 *    （计量中途改接线一律不判完整试验）；
 * 3. 认定的实际样机对该试验协议开放。
 * 只证明一个台位、材料矛盾或边界穿越时，受影响试验保持未认定，
 * 不得凭有效校准给出完整结论。
 */

export interface ProofRef {
  kind:"unbox"|"photo";
  id:string;
  swap:string;
  bench:string;
  specimen:string;
  at:number;
  text:string;
  photoSha256?:string;
  source:Source;
  file:FileTag;
}

export type CaseStatus="confirmed"|"incomplete"|"contradicted";
export type ProofSlot="before:A"|"after:A"|"before:B"|"after:B";

export interface CaseView {
  id:string;
  benchA:string;
  sampleA:string;
  benchB:string;
  sampleB:string;
  handoverAt:number;
  status:CaseStatus;
  missing:ProofSlot[];
  contradictions:string[];
  proofs:ProofRef[];
  declaration:Source;
  file:FileTag;
}

export type Verdict="as_recorded"|"verified"|"reassigned"|"unresolved";
export type Period="before"|"after"|"crossing"|"none";

export interface Attribution {
  run:string;
  state:Result["state"];
  bench:string;
  seq:number;
  started:number;
  recordedSpecimen:string;
  recordedLabel:string;
  recordedFamily:string;
  measuredFrom:number;
  measuredTo:number;
  caseId:string|null;
  period:Period;
  actualSpecimen:string|null;
  actualLabel:string|null;
  actualFamily:string|null;
  verdict:Verdict;
  reasons:string[];
  proofs:ProofRef[];
  recordedLine:Source;
  endLine:Source;
}

export interface ActualRunRow {
  run:string;
  bench:string;
  seq:number;
  verdict:Verdict;
  state:Result["state"];
  mwms:number|null;
  energy:string;
  recordedSpecimen:string;
  recordedLabel:string;
  rLine:Source;
  endLine:Source;
  proofs:ProofRef[];
}

export interface SampleReconciliation {
  specimen:string;
  label:string;
  family:string;
  recordedRuns:string[];
  actualRuns:ActualRunRow[];
  evaluatedEnergy:string;
  reassignedIn:string[];
  reassignedOut:string[];
}

export interface BenchPosition {
  bench:string;
  label:string;
  runs:Array<{
    run:string;seq:number;started:number;
    recordedSpecimen:string;actualSpecimen:string|null;verdict:Verdict;state:Result["state"];
    rLine:Source;endLine:Source;
  }>;
}

export interface BlockedRun {
  run:string;
  bench:string;
  recordedSpecimen:string;
  state:Result["state"];
  reasons:string[];
}

export interface Reconciliation {
  samples:SampleReconciliation[];
  benches:BenchPosition[];
  blocked:BlockedRun[];
  conflicts:string[];
}

export interface SwapReview {
  lab:string;
  registry:string;
  tape:{bytes:number;sha256:string};
  materials:FileTag[];
  counts:{swap:number;unbox:number;photo:number;records:number;receipts:number;duplicates:number;orphanEvidence:number};
  cases:CaseView[];
  attributions:Attribution[];
  reconciliation:Reconciliation;
}

function proofRef(e:HandoffEvidence,register:HandoffRegister):ProofRef{
  const file=register.fileOf(e.kind+":"+e.id)!;
  return {kind:e.kind,id:e.id,swap:e.swap,bench:e.bench,specimen:e.specimen,at:e.at,
    text:e.text,...(e.photoSha256?{photoSha256:e.photoSha256}:{}),source:e.source,file};
}

function buildCase(d:SwapDeclaration,evidence:HandoffEvidence[],register:HandoffRegister):CaseView{
  const slots=new Map<ProofSlot,HandoffEvidence[]>();
  const contradictions:string[]=[];
  const slotOf=(side:"A"|"B",era:"before"|"after"):ProofSlot=>`${era}:${side}` as ProofSlot;
  for(const e of evidence){
    if(e.swap!==d.id) continue;
    const side:"A"|"B"|null=e.bench===d.benchA?"A":e.bench===d.benchB?"B":null;
    if(!side){
      contradictions.push(`bench_not_in_swap:${e.id}`);
      continue;
    }
    const beforeSample=side==="A"?d.sampleA:d.sampleB;
    const afterSample=side==="A"?d.sampleB:d.sampleA;
    const era:"before"|"after"=e.at<d.at?"before":"after";
    const expected=era==="before"?beforeSample:afterSample;
    if(e.specimen!==expected){
      contradictions.push(`${era}_sample_mismatch:${e.id}`);
    }
    const slot=slotOf(side,era);
    slots.set(slot,[...(slots.get(slot)??[]),e]);
  }
  const missing:ProofSlot[]=[];
  const proofs:ProofRef[]=[];
  for(const side of ["A","B"] as const){
    for(const era of ["before","after"] as const){
      const slot=slotOf(side,era);
      const items=(slots.get(slot)??[]).slice().sort((a,b)=>a.at-b.at||compare(a.id,b.id));
      if(!items.length) missing.push(slot);
      for(const e of items) proofs.push(proofRef(e,register));
    }
  }
  proofs.sort((a,b)=>a.at-b.at||compare(a.id,b.id));
  const status:CaseStatus=contradictions.length?"contradicted":missing.length?"incomplete":"confirmed";
  return {id:d.id,benchA:d.benchA,sampleA:d.sampleA,benchB:d.benchB,sampleB:d.sampleB,
    handoverAt:d.at,status,missing,contradictions,proofs,declaration:d.source,
    file:register.fileOf("swap:"+d.id)!};
}

function caseProofs(c:CaseView,side:"A"|"B",period:"before"|"after"):ProofRef[]{
  const expected=period==="before"
    ?(side==="A"?c.sampleA:c.sampleB)
    :(side==="A"?c.sampleB:c.sampleA);
  return c.proofs.filter(p=>p.bench===(side==="A"?c.benchA:c.benchB)&&
    p.at<(period==="before"?c.handoverAt:Infinity)&&
    p.at>= (period==="after"?c.handoverAt:-Infinity)&&p.specimen===expected);
}

function uniqueStrings(values:string[]):string[]{
  return [...new Set(values)];
}

function uniqueProofs(values:ProofRef[]):ProofRef[]{
  const seen=new Set<string>();
  const out:ProofRef[]=[];
  for(const p of values){
    const key=p.file.index+":"+p.source.from+":"+p.source.sha256;
    if(seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

interface CandidateEvaluation{
  case:CaseView;
  side:"A"|"B";
  period:Period;
  mapped:string|null;
  reasons:string[];
  proofs:ProofRef[];
}

function evaluateRun(r:Result,cases:CaseView[],registry:Ingested["ledger"]["registry"]):Attribution{
  const h=r.header;
  const roster=registry.roster();
  const sampleRow=new Map(roster.samples.map(s=>[s.id,s]));
  const recorded=sampleRow.get(h.specimen);
  const span=r.tickSpan;
  const from=span?h.started+span.first:h.started;
  const to=span?h.started+span.last:h.started;
  const base:Attribution={
    run:h.run,state:r.state,bench:h.bench,seq:h.seq,started:h.started,
    recordedSpecimen:h.specimen,recordedLabel:recorded?.label??h.specimen,
    recordedFamily:r.family,measuredFrom:from,measuredTo:to,
    caseId:null,period:"none",actualSpecimen:null,actualLabel:null,actualFamily:null,
    verdict:"unresolved",reasons:[],proofs:[],recordedLine:h.source,endLine:r.end
  };
  const candidates=cases.filter(c=>c.benchA===h.bench||c.benchB===h.bench);
  if(candidates.length===0){
    return {...base,period:"none",actualSpecimen:h.specimen,
      actualLabel:recorded?.label??null,actualFamily:r.family,verdict:"as_recorded"};
  }
  const evaluations:CandidateEvaluation[]=candidates.map(c=>{
    const side:"A"|"B"=c.benchA===h.bench?"A":"B";
    let period:Period;
    if(from<c.handoverAt&&c.handoverAt<to) period="crossing";
    else if(to<=c.handoverAt) period="before";
    else period="after";
    const beforeSample=side==="A"?c.sampleA:c.sampleB;
    const afterSample=side==="A"?c.sampleB:c.sampleA;
    const mapped=period==="before"?beforeSample:period==="after"?afterSample:null;
    const reasons:string[]=[];
    const proofs:ProofRef[]=[];
    if(period==="crossing"){
      reasons.push("mid_run_change");
    }else if(c.status!=="confirmed"){
      if(period==="after"){
        reasons.push("swap_evidence_incomplete:"+c.id+":"+(c.missing.join("|")||c.status));
      }
    }else if(mapped){
      const actual=sampleRow.get(mapped);
      if(!actual?.protocols.includes(h.protocol)) reasons.push("protocol_not_open");
      else proofs.push(...caseProofs(c,side,period));
    }
    return {case:c,side,period,mapped,reasons,proofs};
  });
  const blocking=evaluations.flatMap(e=>e.reasons);
  const authoritative=evaluations.filter(e=>e.case.status==="confirmed"&&e.period!=="crossing"&&!e.reasons.length);
  const mappings=uniqueStrings(authoritative.map(e=>e.mapped!).filter(Boolean));
  if(mappings.length>1) blocking.push("swap_mapping_conflict:"+h.run);
  if(blocking.length){
    const first=evaluations[0]!;
    return {...base,caseId:first.case.id,period:evaluations.some(e=>e.period==="crossing")?"crossing":first.period,
      verdict:"unresolved",reasons:uniqueStrings(blocking),
      proofs:uniqueProofs(evaluations.flatMap(e=>e.proofs))};
  }
  if(authoritative.length===0){
    // 仅有未完整证明的换台案，且试验全部位于交接边界之前：原台位标签本身成立。
    const first=evaluations[0]!;
    return {...base,caseId:first.case.id,period:first.period==="crossing"?"crossing":first.period,
      actualSpecimen:h.specimen,actualLabel:recorded?.label??null,actualFamily:r.family,
      verdict:"as_recorded",proofs:uniqueProofs(evaluations.flatMap(e=>e.proofs))};
  }
  const mapped=mappings[0]!;
  const actual=sampleRow.get(mapped);
  const chosen=authoritative[0]!;
  return {...base,caseId:chosen.case.id,period:chosen.period as "before"|"after",
    actualSpecimen:mapped,actualLabel:actual?.label??mapped,actualFamily:actual?.family??r.family,
    verdict:mapped===h.specimen?"verified":"reassigned",
    proofs:uniqueProofs(authoritative.flatMap(e=>e.proofs))};
}

export function buildReconciliation(
  input:Ingested,
  attributions:Attribution[],
  cases:CaseView[]
):Reconciliation{
  const roster=input.ledger.registry.roster();
  const results=new Map(input.ledger.results().map(r=>[r.header.run,r]));
  const byRun=new Map(attributions.map(a=>[a.run,a]));
  const finalStates=new Set(["eligible","over_limit"]);

  const samples:SampleReconciliation[]=roster.samples.map(sample=>{
    const recorded=attributions.filter(a=>a.recordedSpecimen===sample.id);
    const actual=attributions.filter(a=>a.actualSpecimen===sample.id&&a.verdict!=="unresolved");
    const actualRuns:ActualRunRow[]=actual
      .filter(a=>{const r=results.get(a.run);return r&&finalStates.has(r.state);})
      .map(a=>{
        const r=results.get(a.run)!;
        return {run:a.run,bench:a.bench,seq:a.seq,verdict:a.verdict,state:a.state,
          mwms:r.mwms,energy:String(r.mwms??0),recordedSpecimen:a.recordedSpecimen,
          recordedLabel:a.recordedLabel,rLine:a.recordedLine,endLine:a.endLine,proofs:a.proofs};
      })
      .sort((a,b)=>compare(a.run,b.run));
    const evaluatedEnergy=actualRuns.reduce((total,row)=>total+BigInt(row.mwms??0),0n).toString();
    return {
      specimen:sample.id,label:sample.label,family:sample.family,
      recordedRuns:recorded.map(a=>a.run).sort(compare),
      actualRuns,evaluatedEnergy,
      reassignedIn:actual.filter(a=>a.recordedSpecimen!==sample.id).map(a=>a.run).sort(compare),
      reassignedOut:recorded.filter(a=>a.verdict==="reassigned"&&a.actualSpecimen!==sample.id)
        .map(a=>a.run).sort(compare)
    };
  });

  const benches:BenchPosition[]=roster.benches.map(bench=>({
    bench:bench.id,label:bench.label,
    runs:attributions.filter(a=>a.bench===bench.id)
      .sort((a,b)=>a.seq-b.seq||compare(a.run,b.run))
      .map(a=>({run:a.run,seq:a.seq,started:a.started,recordedSpecimen:a.recordedSpecimen,
        actualSpecimen:a.actualSpecimen,verdict:a.verdict,state:a.state,
        rLine:a.recordedLine,endLine:a.endLine}))
  }));

  const blocked:BlockedRun[]=attributions
    .filter(a=>a.verdict==="unresolved"||results.get(a.run)?.state==="needs_review")
    .map(a=>({run:a.run,bench:a.bench,recordedSpecimen:a.recordedSpecimen,state:a.state,
      reasons:uniqueStrings([...a.reasons,
        ...(results.get(a.run)?.state==="needs_review"?["measurement_needs_review"]:[])])}))
    .sort((a,b)=>compare(a.run,b.run));

  const conflicts:string[]=[];
  for(const c of cases) for(const contradiction of c.contradictions) conflicts.push(`${c.id}:${contradiction}`);
  const claims=new Map<string,string[]>();
  for(const a of attributions){
    if(a.actualSpecimen&&a.verdict!=="unresolved"){
      const list=claims.get(a.run)??[];
      list.push(a.actualSpecimen);
      claims.set(a.run,list);
    }
  }
  for(const [run,owners] of claims){
    if(new Set(owners).size>1) conflicts.push(`double_attribution:${run}`);
  }
  for(const a of attributions) for(const reason of a.reasons) if(reason.startsWith("swap_mapping_conflict")) conflicts.push(reason);

  return {samples,benches,blocked,conflicts};
}

/** 计算完整换台认定：案件证据门槛、逐试验归属与物理样机核对视图。 */
export function reviewSwaps(input:Ingested,register:HandoffRegister):SwapReview{
  const records=register.records();
  const declarations=records.filter((r):r is SwapDeclaration=>r.kind==="swap")
    .sort((a,b)=>compare(a.id,b.id));
  const evidence=records.filter((r):r is HandoffEvidence=>r.kind!=="swap");
  const cases=declarations.map(d=>buildCase(d,evidence,register));
  const attributions=input.ledger.results().map(r=>evaluateRun(r,cases,input.ledger.registry));
  const reconciliation=buildReconciliation(input,attributions,cases);
  const summary=register.summary();
  return {
    lab:input.ledger.registry.lab,
    registry:input.ledger.registry.fingerprint,
    tape:{bytes:input.bytes,sha256:input.sha256},
    materials:register.files.map(tag=>({...tag})),
    counts:{swap:summary.records.swap,unbox:summary.records.unbox,photo:summary.records.photo,
      records:summary.records.total,receipts:summary.receipts,duplicates:summary.duplicates,
      orphanEvidence:summary.orphanEvidence},
    cases,attributions,reconciliation
  };
}

/** 语义别名：强调“把试验归属到真实样机”。 */
export const attributeSwaps=reviewSwaps;
export const evaluateSwaps=reviewSwaps;
export const recognizeSwaps=reviewSwaps;
export const settleSwapAttribution=reviewSwaps;

export interface SwapDetermination extends SwapReview{
  schema:"swap-determination/1";
  legacyDigest:string|null;
  legacyReport:unknown;
  digest:string;
}

/**
 * 签发换台认定。可附带此前由 publish 签发的旧报告：旧报告原样嵌入，
 * 其中的 specimen/label 即“当时原编号”，认定结果另列实际样机与影响。
 */
export function publishSwap(
  input:Ingested,
  register:HandoffRegister,
  legacyReport:unknown=null
):SwapDetermination{
  check(!input.error,"input_partial",input.parsed,"残缺的计量来件不能出具换台认定");
  let legacyDigest:string|null=null;
  if(legacyReport!==null){
    const checked=verify(input,legacyReport);
    legacyDigest=checked.digest;
  }
  const review=reviewSwaps(input,register);
  const document={
    schema:"swap-determination/1" as const,
    ...review,
    legacyDigest,
    legacyReport
  };
  return {...document,digest:digest(JSON.stringify(document))};
}

export const publishSwapDetermination=publishSwap;
export const issueSwapDetermination=publishSwap;
export const signSwapReview=publishSwap;

export function verifySwap(
  input:Ingested,
  register:HandoffRegister,
  raw:unknown,
  legacyReport:unknown=undefined
):{verified:true;digest:string;cases:number;attributions:number} {
  const row=object(raw,[
    "schema","lab","registry","tape","materials","counts","cases","attributions",
    "reconciliation","legacyDigest","legacyReport","digest"
  ]);
  check(row.schema==="swap-determination/1","swap_schema",0,"不是换台认定文书");
  const legacy=legacyReport!==undefined?legacyReport:row.legacyReport;
  const rebuilt=publishSwap(input,register,legacy??null);
  check(typeof row.digest==="string"&&/^[a-f0-9]{64}$/u.test(row.digest),"swap_digest",0,"认定摘要须为小写 SHA-256");
  check(rebuilt.digest===row.digest&&JSON.stringify(rebuilt)===JSON.stringify(row),
    "swap_proof",0,"换台认定不能由原计量来件与交接材料复算");
  return {verified:true,digest:rebuilt.digest,cases:rebuilt.cases.length,attributions:rebuilt.attributions.length};
}

export const verifySwapDetermination=verifySwap;
export const checkSwapDetermination=verifySwap;
export const verifySwapAttribution=verifySwap;
