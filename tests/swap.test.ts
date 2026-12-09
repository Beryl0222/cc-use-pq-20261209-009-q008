import test from "node:test";
import assert from "node:assert/strict";
import {readFile,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {ingest} from "../src/office/intake.js";
import {publish,verify} from "../src/office/reports.js";
import {HandoffRegister,ingestHandoffFile,confirmHandoffEvidence} from "../src/office/handoff.js";
import {reviewSwaps,publishSwap,verifySwap} from "../src/office/swap.js";
import {encodeHandoff,photoDigest,type HandoffInput} from "../src/tape/handoff.js";
import {configuration,registry,trial,points,selected,temporary,put} from "./fixture.js";

const SWAP_AT=49_000;

function measureLog(){
  return Buffer.concat([
    trial({run:"APre",bench:"BenchA",specimen:"Cooler1",meter:"MeterA",started:1000,seq:1},points(500)),
    trial({run:"ACross",bench:"BenchA",specimen:"Cooler1",meter:"MeterA",started:46000,seq:2},points(500)),
    trial({run:"APost",bench:"BenchA",specimen:"Cooler1",meter:"MeterA",started:60000,seq:3},points(800)),
    trial({run:"BPre",bench:"BenchB",specimen:"Cooler2",meter:"MeterB",started:2000,seq:1},points(500)),
    trial({run:"BPost",bench:"BenchB",specimen:"Cooler2",meter:"MeterB",started:62000,seq:2},points(600))
  ]);
}

const photoA=Buffer.from("cable-photo-BenchA-after-Cooler2-bytes");
const photoB=Buffer.from("cable-photo-BenchB-after-Cooler1-bytes");
const shaA=photoDigest(photoA);
const shaB=photoDigest(photoB);

function handoffInputs(duplicate=false):HandoffInput[]{
  const rows:HandoffInput[]=[
    {kind:"swap",id:"SWAP1",benchA:"BenchA",sampleA:"Cooler1",benchB:"BenchB",sampleB:"Cooler2",at:SWAP_AT},
    {kind:"unbox",id:"U-A-BEFORE",swap:"SWAP1",bench:"BenchA",specimen:"Cooler1",at:3000,text:"甲台开箱记录-原装机"},
    {kind:"photo",id:"X-A-AFTER",swap:"SWAP1",bench:"BenchA",specimen:"Cooler2",at:55000,sha256:shaA,text:"甲台线缆照片-换入乙机"},
    {kind:"unbox",id:"U-B-BEFORE",swap:"SWAP1",bench:"BenchB",specimen:"Cooler2",at:4000,text:"乙台开箱记录-原装机"},
    {kind:"photo",id:"X-B-AFTER",swap:"SWAP1",bench:"BenchB",specimen:"Cooler1",at:56000,sha256:shaB,text:"乙台线缆照片-换入甲机"}
  ];
  if(duplicate) rows.push(rows[1]!);
  return rows;
}

async function setup(root:string){
  const configPath=await put(root,"registry.json",JSON.stringify(configuration()));
  const measurePath=await put(root,"measure.log",measureLog());
  const handoffPath=await put(root,"handoff.log",encodeHandoff(handoffInputs(true)));
  const photoAPath=join(root,"photo-a.jpg");
  const photoBPath=join(root,"photo-b.jpg");
  await writeFile(photoAPath,photoA);
  await writeFile(photoBPath,photoB);
  return {configPath,measurePath,handoffPath,photoAPath,photoBPath};
}

async function loadReview(root:string,chunk=8192){
  const paths=await setup(root);
  const reg=registry();
  const measurement=await ingest(paths.measurePath,reg,chunk);
  const handoff=new HandoffRegister(reg);
  const file=await ingestHandoffFile(paths.handoffPath,reg,chunk,handoff,false,0);
  const review=reviewSwaps(measurement,handoff);
  return {...paths,reg,measurement,handoff,file,review};
}

test("两台位前后证据齐全时，换台后的试验认定给真实样机且不重复评价",()=>temporary(async root=>{
  const {review}=await loadReview(root);
  const c=review.cases[0]!;
  assert.equal(c.id,"SWAP1");
  assert.equal(c.status,"confirmed");
  assert.deepEqual(c.missing,[]);
  assert.deepEqual(c.contradictions,[]);
  assert.equal(c.proofs.length,4);
  assert.equal(review.counts.records,5);
  assert.equal(review.counts.duplicates,1);

  const byRun=new Map(review.attributions.map(a=>[a.run,a]));
  assert.equal(byRun.get("APre")!.verdict,"verified");
  assert.equal(byRun.get("APre")!.actualSpecimen,"Cooler1");
  assert.equal(byRun.get("APre")!.period,"before");
  assert.equal(byRun.get("BPre")!.verdict,"verified");
  assert.equal(byRun.get("BPre")!.actualSpecimen,"Cooler2");

  const postA=byRun.get("APost")!;
  assert.equal(postA.verdict,"reassigned");
  assert.equal(postA.recordedSpecimen,"Cooler1");
  assert.equal(postA.actualSpecimen,"Cooler2");
  assert.equal(postA.actualLabel,"立式样机乙");
  assert.equal(postA.period,"after");
  assert.equal(postA.reasons.length,0);
  assert.equal(postA.proofs.length,1);
  assert.equal(postA.proofs[0]!.id,"X-A-AFTER");

  const postB=byRun.get("BPost")!;
  assert.equal(postB.verdict,"reassigned");
  assert.equal(postB.recordedSpecimen,"Cooler2");
  assert.equal(postB.actualSpecimen,"Cooler1");
  assert.equal(postB.proofs[0]!.id,"X-B-AFTER");

  const r=review.reconciliation;
  assert.deepEqual(r.conflicts,[]);
  const cool1=r.samples.find(s=>s.specimen==="Cooler1")!;
  assert.deepEqual(cool1.recordedRuns,["ACross","APost","APre"]);
  assert.deepEqual(cool1.actualRuns.map(row=>[row.run,row.verdict,row.mwms]),
    [["APre","verified",4_000_000],["BPost","reassigned",4_800_000]]);
  assert.equal(cool1.evaluatedEnergy,"8800000");
  assert.deepEqual(cool1.reassignedIn,["BPost"]);
  assert.deepEqual(cool1.reassignedOut,["APost"]);

  const cool2=r.samples.find(s=>s.specimen==="Cooler2")!;
  assert.deepEqual(cool2.actualRuns.map(row=>[row.run,row.verdict,row.mwms,row.state]),
    [["APost","reassigned",6_400_000,"over_limit"],["BPre","verified",4_000_000,"eligible"]]);
  assert.equal(cool2.evaluatedEnergy,"10400000");
  assert.deepEqual(cool2.reassignedIn,["APost"]);
  assert.deepEqual(cool2.reassignedOut,["BPost"]);

  // 每件被评价的试验只归属一件样机：实际结果行总数恰好是四条终态试验。
  const claimed=r.samples.flatMap(s=>s.actualRuns.map(row=>row.run));
  assert.deepEqual([...claimed].sort(),["APost","APre","BPost","BPre"]);
  assert.equal(new Set(claimed).size,claimed.length);

  const benchA=r.benches.find(b=>b.bench==="BenchA")!;
  assert.deepEqual(benchA.runs.map(row=>[row.run,row.seq,row.recordedSpecimen,row.actualSpecimen]),
    [["APre",1,"Cooler1","Cooler1"],["ACross",2,"Cooler1",null],["APost",3,"Cooler1","Cooler2"]]);
  assert.ok(benchA.runs[0]!.rLine.from===0||benchA.runs[0]!.rLine.from>=0);
  assert.equal(benchA.runs[2]!.rLine.sha256.length,64);
  const benchB=r.benches.find(b=>b.bench==="BenchB")!;
  assert.deepEqual(benchB.runs.map(row=>row.run),["BPre","BPost"]);
}));

test("计量中途跨过交接边界时，有效校准也不能判成完整试验",()=>temporary(async root=>{
  const {measurement,review}=await loadReview(root);
  const cross=review.attributions.find(a=>a.run==="ACross")!;
  assert.equal(cross.verdict,"unresolved");
  assert.equal(cross.actualSpecimen,null);
  assert.equal(cross.period,"crossing");
  assert.ok(cross.reasons.includes("mid_run_change"));
  // 仪表与校准本身完全有效，计量状态仍是合格——身份认定独立拦截。
  assert.equal(measurement.ledger.result("ACross").state,"eligible");
  assert.equal(measurement.ledger.result("ACross").mwms,4_000_000);
  const blocked=review.reconciliation.blocked;
  assert.equal(blocked.length,1);
  assert.equal(blocked[0]!.run,"ACross");
  assert.ok(blocked[0]!.reasons.includes("mid_run_change"));
  const cool1=review.reconciliation.samples.find(s=>s.specimen==="Cooler1")!;
  assert.ok(!cool1.actualRuns.some(row=>row.run==="ACross"));
}));

test("只证明一个台位时，受影响试验全部待认定且不进入样机结果",()=>temporary(async root=>{
  const reg=registry();
  const measurePath=await put(root,"one-side.log",Buffer.concat([
    trial({run:"O-A",bench:"BenchA",specimen:"Cooler1",meter:"MeterA",started:60000,seq:1},points(500)),
    trial({run:"O-B",bench:"BenchB",specimen:"Cooler2",meter:"MeterB",started:62000,seq:1},points(500))
  ]));
  const handoffPath=await put(root,"one-side-handoff.log",encodeHandoff([
    {kind:"swap",id:"SWAPX",benchA:"BenchA",sampleA:"Cooler1",benchB:"BenchB",sampleB:"Cooler2",at:SWAP_AT},
    {kind:"unbox",id:"U-A",swap:"SWAPX",bench:"BenchA",specimen:"Cooler1",at:3000,text:"甲台开箱"},
    {kind:"photo",id:"X-A",swap:"SWAPX",bench:"BenchA",specimen:"Cooler2",at:55000,sha256:shaA,text:"甲台照片"}
  ]));
  const measurement=await ingest(measurePath,reg);
  const handoff=new HandoffRegister(reg);
  const file=await ingestHandoffFile(handoffPath,reg,8192,handoff);
  const review=reviewSwaps(measurement,handoff);
  const c=review.cases[0]!;
  assert.equal(c.status,"incomplete");
  assert.deepEqual(c.missing.sort(),["after:B","before:B"]);
  for(const run of ["O-A","O-B"]){
    const a=review.attributions.find(x=>x.run===run)!;
    assert.equal(a.verdict,"unresolved");
    assert.equal(a.actualSpecimen,null);
    assert.ok(a.reasons.some(reason=>reason.startsWith("swap_evidence_incomplete:SWAPX")));
  }
  assert.equal(review.reconciliation.blocked.length,2);
  const claimed=review.reconciliation.samples.flatMap(s=>s.actualRuns.map(r=>r.run));
  assert.deepEqual(claimed,[]);
  // 签发认定文书仍可生成，但其中保留待认定清单而非虚假归属。
  const doc=publishSwap(measurement,handoff);
  assert.equal(doc.digest.length,64);
  assert.equal(doc.reconciliation.blocked.length,2);
  assert.equal(verifySwap(measurement,handoff,doc).verified,true);
  void file;
}));

test("任何分块宽度下交接认定逐字节稳定，迟到材料可后补",()=>temporary(async root=>{
  const paths=await setup(root);
  const reg=registry();
  const measurement=await ingest(paths.measurePath,reg,1);
  const reviews=[];
  for(const chunk of [1,7,4096,262144]){
    const handoff=new HandoffRegister(reg);
    await ingestHandoffFile(paths.handoffPath,reg,chunk,handoff);
    reviews.push(JSON.stringify(reviewSwaps(measurement,handoff)));
  }
  assert.equal(new Set(reviews).size,1);
  // 先收计量、后到交接材料：同一册资料在任意到达顺序下结论一致。
  const late=new HandoffRegister(reg);
  await ingestHandoffFile(paths.handoffPath,reg,1,late);
  const lateReview=reviewSwaps(measurement,late);
  assert.equal(lateReview.attributions.find(a=>a.run==="APost")!.actualSpecimen,"Cooler2");
}));

test("重复材料只记重复回执，同编号异内容按冲突拒绝",()=>temporary(async root=>{
  const paths=await setup(root);
  const reg=registry();
  const handoff=new HandoffRegister(reg);
  await ingestHandoffFile(paths.handoffPath,reg,13,handoff);
  const receipts=handoff.history();
  const duplicates=receipts.filter(r=>r.status==="duplicate");
  assert.equal(duplicates.length,1);
  assert.equal(duplicates[0]!.id,"U-A-BEFORE");
  const uA=handoff.records().find(r=>r.kind==="unbox"&&r.id==="U-A-BEFORE")!;
  assert.equal(duplicates[0]!.original?.from,uA.source.from);
  assert.ok(duplicates[0]!.from>uA.source.from);
  assert.equal(handoff.records().length,5);

  const conflictPath=await put(root,"conflict.log",encodeHandoff([
    {kind:"swap",id:"DUP",benchA:"BenchA",sampleA:"Cooler1",benchB:"BenchB",sampleB:"Cooler2",at:1000},
    {kind:"swap",id:"DUP",benchA:"BenchA",sampleA:"Cooler1",benchB:"BenchB",sampleB:"Cooler2",at:2000}
  ]));
  await assert.rejects(
    ingestHandoffFile(conflictPath,reg,8192,new HandoffRegister(reg)),
    {code:"handoff_conflict"}
  );
}));

test("开箱行与照片均可离线复核，原件改动被发现",()=>temporary(async root=>{
  const paths=await setup(root);
  const reg=registry();
  const handoff=new HandoffRegister(reg);
  const file=await ingestHandoffFile(paths.handoffPath,reg,4,handoff);
  const uA=handoff.records().find(r=>r.kind==="unbox"&&r.id==="U-A-BEFORE")!;
  const xA=handoff.records().find(r=>r.kind==="photo"&&r.id==="X-A-AFTER")!;
  const request={lines:[uA.source,xA.source],photos:[{id:"X-A-AFTER",path:paths.photoAPath}]};
  const confirmed=await confirmHandoffEvidence(paths.handoffPath,handoff,file,request);
  assert.equal(confirmed.lines.length,2);
  assert.ok(confirmed.lines[0]!.body.startsWith("U\tU-A-BEFORE"));
  assert.ok(confirmed.lines[1]!.body.startsWith("X\tX-A-AFTER"));
  assert.deepEqual(confirmed.photos,[{id:"X-A-AFTER",bytes:photoA.length,sha256:shaA,expected:shaA,verified:true}]);

  await writeFile(paths.photoAPath,Buffer.from("different-photo-bytes"));
  await assert.rejects(
    confirmHandoffEvidence(paths.handoffPath,handoff,file,
      {lines:[],photos:[{id:"X-A-AFTER",path:paths.photoAPath}]}),
    {code:"photo_digest"}
  );

  // 篡改交接原件中 U-A-BEFORE 行的时间数字（等长、仍可解析），
  // 登记册仍保存原摘要，离线复核必须在原件哈希处发现变化。
  const original=await readFile(paths.handoffPath,"utf8");
  const tamperedText=original.replace(
    "U-A-BEFORE\tSWAP1\tBenchA\tCooler1\t3000\t",
    "U-A-BEFORE\tSWAP1\tBenchA\tCooler1\t3001\t"
  );
  assert.notEqual(tamperedText,original);
  await put(root,"handoff.log",Buffer.from(tamperedText,"utf8"));
  await assert.rejects(
    confirmHandoffEvidence(paths.handoffPath,handoff,file,{lines:[uA.source],photos:[]}),
    {code:"proof_mismatch"}
  );
}));

test("旧报告保留当时原编号，换台认定嵌入并引用旧报告且可复算",()=>temporary(async root=>{
  const paths=await setup(root);
  const reg=registry();
  const measurement=await ingest(paths.measurePath,reg);
  const oldReport=publish(measurement,{...selected,label:"换台前签发的旧报告"});
  const oldRow=oldReport.rows.find(row=>row.run==="APost")!;
  assert.equal(oldRow.specimen,"Cooler1");
  assert.equal(oldRow.label,"立式样机甲");
  assert.equal(oldRow.mwms,6_400_000);
  assert.equal(oldRow.state,"over_limit");
  assert.equal(verify(measurement,oldReport).verified,true);

  const handoff=new HandoffRegister(reg);
  await ingestHandoffFile(paths.handoffPath,reg,8192,handoff);
  const determination=publishSwap(measurement,handoff,oldReport);
  assert.equal(determination.legacyDigest,oldReport.digest);
  const embedded=(determination.legacyReport as typeof oldReport).rows.find(row=>row.run==="APost")!;
  assert.equal(embedded.specimen,"Cooler1");
  assert.equal(embedded.label,"立式样机甲");
  const attr=determination.attributions.find(a=>a.run==="APost")!;
  assert.equal(attr.actualSpecimen,"Cooler2");
  assert.equal(verifySwap(measurement,handoff,determination).verified,true);

  // 经 JSON 落盘再读回（模拟 swap-verify 不带 --legacy），用内嵌旧报告复算。
  const roundTrip=JSON.parse(JSON.stringify(determination)) as typeof determination;
  assert.equal(verifySwap(measurement,handoff,roundTrip).verified,true);

  const forged=structuredClone(determination);
  forged.attributions.find(a=>a.run==="APost")!.actualSpecimen="Cooler1";
  assert.throws(()=>verifySwap(measurement,handoff,forged),{code:"swap_proof"});
  const forgedDigest={...determination,digest:"0".repeat(64)};
  assert.throws(()=>verifySwap(measurement,handoff,forgedDigest),{code:"swap_proof"});

  // 旧报告本身始终可凭原登记与原来件复算，不受后来认定影响。
  assert.equal(verify(measurement,oldReport).digest,oldReport.digest);
}));

test("两边材料分文件分块到达时合并认定，坐标按文件区分",()=>temporary(async root=>{
  const reg=registry();
  const measurePath=await put(root,"measure.log",measureLog());
  const measurement=await ingest(measurePath,reg,1);
  const sideA=encodeHandoff([
    {kind:"swap",id:"SWAP1",benchA:"BenchA",sampleA:"Cooler1",benchB:"BenchB",sampleB:"Cooler2",at:SWAP_AT},
    {kind:"unbox",id:"U-A-BEFORE",swap:"SWAP1",bench:"BenchA",specimen:"Cooler1",at:3000,text:"甲台开箱记录"},
    {kind:"photo",id:"X-A-AFTER",swap:"SWAP1",bench:"BenchA",specimen:"Cooler2",at:55000,sha256:shaA,text:"甲台照片"}
  ]);
  const sideB=encodeHandoff([
    {kind:"unbox",id:"U-B-BEFORE",swap:"SWAP1",bench:"BenchB",specimen:"Cooler2",at:4000,text:"乙台开箱记录"},
    {kind:"photo",id:"X-B-AFTER",swap:"SWAP1",bench:"BenchB",specimen:"Cooler1",at:56000,sha256:shaB,text:"乙台照片"}
  ]);
  const pathA=await put(root,"side-a.log",sideA);
  const pathB=await put(root,"side-b.log",sideB);
  const handoff=new HandoffRegister(reg);
  const fileA=await ingestHandoffFile(pathA,reg,1,handoff,false,0);
  const fileB=await ingestHandoffFile(pathB,reg,7,handoff,false,1);
  assert.equal(fileA.bytes,sideA.length);
  assert.equal(fileB.bytes,sideB.length);
  const review=reviewSwaps(measurement,handoff);
  assert.equal(review.cases[0]!.status,"confirmed");
  assert.equal(review.counts.records,5);
  assert.equal(review.counts.duplicates,0);
  const proofs=review.cases[0]!.proofs;
  const aProof=proofs.find(p=>p.id==="X-A-AFTER")!;
  const bProof=proofs.find(p=>p.id==="X-B-AFTER")!;
  assert.equal(aProof.file.index,0);
  assert.equal(bProof.file.index,1);
  assert.ok(handoff.source(1,bProof.source.from));
  assert.equal(review.attributions.find(a=>a.run==="APost")!.actualSpecimen,"Cooler2");
  assert.equal(review.attributions.find(a=>a.run==="BPost")!.actualSpecimen,"Cooler1");
  // 甲边材料整包迟到重送：同编号语义重复，不新增记录。
  const again=await ingestHandoffFile(pathA,reg,1,handoff,false,0);
  assert.equal(handoff.records().length,5);
  assert.equal(handoff.history().filter(r=>r.status==="duplicate").length,3);
  void again;
}));

test("矛盾证据使案件作废且不产生归属",()=>temporary(async root=>{
  const reg=registry();
  const measurePath=await put(root,"m.log",trial({run:"M1",bench:"BenchA",specimen:"Cooler1",meter:"MeterA",started:60000,seq:1},points(500)));
  const handoffPath=await put(root,"h.log",encodeHandoff([
    {kind:"swap",id:"SW",benchA:"BenchA",sampleA:"Cooler1",benchB:"BenchB",sampleB:"Cooler2",at:49000},
    {kind:"unbox",id:"UA",swap:"SW",bench:"BenchA",specimen:"Cooler1",at:3000,text:"a"},
    {kind:"photo",id:"XA",swap:"SW",bench:"BenchA",specimen:"Cooler1",at:55000,sha256:shaA,text:"矛盾照片"},
    {kind:"unbox",id:"UB",swap:"SW",bench:"BenchB",specimen:"Cooler2",at:4000,text:"b"},
    {kind:"photo",id:"XB",swap:"SW",bench:"BenchB",specimen:"Cooler1",at:56000,sha256:shaB,text:"c"}
  ]));
  const measurement=await ingest(measurePath,reg);
  const handoff=new HandoffRegister(reg);
  await ingestHandoffFile(handoffPath,reg,8192,handoff);
  const review=reviewSwaps(measurement,handoff);
  assert.equal(review.cases[0]!.status,"contradicted");
  assert.ok(review.cases[0]!.contradictions.some(x=>x.includes("after_sample_mismatch:XA")));
  const m1=review.attributions[0]!;
  assert.equal(m1.verdict,"unresolved");
  assert.ok(m1.reasons.some(r=>r.startsWith("swap_evidence_incomplete:SW")));
}));
