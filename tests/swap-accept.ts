import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {join} from "node:path";
import {readFile,writeFile} from "node:fs/promises";
import {configuration,trial,points,temporary,put} from "./fixture.js";
import {encodeHandoff,photoDigest,type HandoffInput} from "../src/tape/handoff.js";

const run=promisify(execFile);
const cliPath=join(import.meta.dirname,"..","src","cli.js");

const photoA=Buffer.from("cable-photo-BenchA-after-Cooler2-bytes");
const photoB=Buffer.from("cable-photo-BenchB-after-Cooler1-bytes");
const shaA=photoDigest(photoA);
const shaB=photoDigest(photoB);

async function main(){
  await temporary(async root=>{
    const config=await put(root,"registry.json",JSON.stringify(configuration()));
    const measure=Buffer.concat([
      trial({run:"APre",bench:"BenchA",specimen:"Cooler1",meter:"MeterA",started:1000,seq:1},points(500)),
      trial({run:"ACross",bench:"BenchA",specimen:"Cooler1",meter:"MeterA",started:46000,seq:2},points(500)),
      trial({run:"APost",bench:"BenchA",specimen:"Cooler1",meter:"MeterA",started:60000,seq:3},points(800)),
      trial({run:"BPre",bench:"BenchB",specimen:"Cooler2",meter:"MeterB",started:2000,seq:1},points(500)),
      trial({run:"BPost",bench:"BenchB",specimen:"Cooler2",meter:"MeterB",started:62000,seq:2},points(600))
    ]);
    const measurePath=await put(root,"measure.log",measure);
    await writeFile(join(root,"photo-a.jpg"),photoA);
    await writeFile(join(root,"photo-b.jpg"),photoB);
    const rows:HandoffInput[]=[
      {kind:"swap",id:"SWAP1",benchA:"BenchA",sampleA:"Cooler1",benchB:"BenchB",sampleB:"Cooler2",at:49000},
      {kind:"unbox",id:"U-A-BEFORE",swap:"SWAP1",bench:"BenchA",specimen:"Cooler1",at:3000,text:"甲台开箱记录-原装机"},
      {kind:"photo",id:"X-A-AFTER",swap:"SWAP1",bench:"BenchA",specimen:"Cooler2",at:55000,sha256:shaA,text:"甲台线缆照片-换入乙机"},
      {kind:"unbox",id:"U-B-BEFORE",swap:"SWAP1",bench:"BenchB",specimen:"Cooler2",at:4000,text:"乙台开箱记录-原装机"},
      {kind:"photo",id:"X-B-AFTER",swap:"SWAP1",bench:"BenchB",specimen:"Cooler1",at:56000,sha256:shaB,text:"乙台线缆照片-换入甲机"},
      {kind:"unbox",id:"U-A-BEFORE",swap:"SWAP1",bench:"BenchA",specimen:"Cooler1",at:3000,text:"甲台开箱记录-原装机"}
    ];
    const handoffPath=await put(root,"handoff.log",encodeHandoff(rows));

    const cli=async(command:string,extra:string[]=[])=>{
      const child=await run(process.execPath,[cliPath,command,"--registry",config,...extra],{maxBuffer:16*1024*1024});
      return JSON.parse(child.stdout);
    };

    const h1=await cli("handoff",["--input",handoffPath,"--chunk","1"]);
    const h8=await cli("handoff",["--input",handoffPath,"--chunk","8192"]);
    assert.deepEqual(h1,h8);
    assert.equal(h1.records.total,5);
    assert.equal(h1.records.swap,1);
    assert.equal(h1.records.unbox,2);
    assert.equal(h1.records.photo,2);
    assert.equal(h1.duplicates,1);
    assert.equal(h1.files[0].error,null);

    const oldPath=join(root,"old-report.json");
    const published=await cli("publish",["--input",measurePath,"--chunk","32768",
      "--label","换台前签发的旧报告","--output",oldPath]);
    assert.equal(published.published,5);
    const oldReport=JSON.parse(await readFile(oldPath,"utf8"));
    assert.equal(oldReport.rows.find((r:{run:string})=>r.run==="APost").specimen,"Cooler1");

    const sw1=await cli("swap",["--input",measurePath,"--handoff",handoffPath,"--chunk","1"]);
    const sw8=await cli("swap",["--input",measurePath,"--handoff",handoffPath,"--chunk","8192"]);
    assert.deepEqual(sw1,sw8);
    assert.equal(sw1.cases[0].status,"confirmed");
    const attr=(run:string)=>sw1.attributions.find((a:{run:string})=>a.run===run);
    assert.equal(attr("APost").verdict,"reassigned");
    assert.equal(attr("APost").actualSpecimen,"Cooler2");
    assert.equal(attr("BPost").actualSpecimen,"Cooler1");
    assert.equal(attr("ACross").verdict,"unresolved");
    assert.ok(attr("ACross").reasons.includes("mid_run_change"));
    const cool1=sw1.reconciliation.samples.find((s:{specimen:string})=>s.specimen==="Cooler1");
    assert.equal(cool1.evaluatedEnergy,"8800000");
    const cool2=sw1.reconciliation.samples.find((s:{specimen:string})=>s.specimen==="Cooler2");
    assert.equal(cool2.evaluatedEnergy,"10400000");
    assert.equal(sw1.reconciliation.blocked.length,1);

    const evidenceRequest=join(root,"evidence.json");
    await put(root,"evidence.json",JSON.stringify({
      lines:[sw1.cases[0].declaration,...sw1.cases[0].proofs.map((p:{source:unknown})=>p.source)],
      photos:[
        {id:"X-A-AFTER",path:join(root,"photo-a.jpg")},
        {id:"X-B-AFTER",path:join(root,"photo-b.jpg")}
      ]
    }));
    const ev=await cli("swap-evidence",["--input",handoffPath,"--chunk","4","--request",evidenceRequest]);
    assert.equal(ev.lines.length,5);
    assert.equal(ev.photos.length,2);
    assert.ok(ev.photos.every((p:{verified:boolean})=>p.verified));

    const aliased=await cli("attribution",["--input",measurePath,"--handoff",handoffPath]);
    assert.equal(aliased.cases[0].status,"confirmed");

    // 两边材料拆成两个文件、用重复 --handoff 并入同一认定。
    const sideAPath=await put(root,"side-a.log",encodeHandoff(rows.slice(0,3)));
    const sideBPath=await put(root,"side-b.log",encodeHandoff(rows.slice(3,5)));
    const split=await cli("swap",["--input",measurePath,"--handoff",sideAPath,"--handoff",sideBPath]);
    assert.equal(split.cases[0].status,"confirmed");
    assert.equal(split.attributions.find((a:{run:string})=>a.run==="BPost").actualSpecimen,"Cooler1");
    const reconciled=await cli("reconcile",["--input",measurePath,"--handoff",handoffPath]);
    assert.equal(reconciled.reconciliation.blocked.length,1);

    const determinationPath=join(root,"determination.json");
    const issued=await cli("swap-publish",["--input",measurePath,"--handoff",handoffPath,
      "--report",oldPath,"--output",determinationPath]);
    assert.equal(issued.published,true);
    assert.equal(issued.confirmed,1);
    assert.equal(issued.blocked,1);
    const determination=JSON.parse(await readFile(determinationPath,"utf8"));
    assert.equal(determination.legacyDigest,oldReport.digest);
    assert.equal(determination.legacyReport.rows.find((r:{run:string})=>r.run==="APost").specimen,"Cooler1");

    const verified=await cli("swap-verify",["--input",measurePath,"--handoff",handoffPath,"--report",determinationPath]);
    assert.equal(verified.verified,true);
    assert.equal(verified.attributions,5);
    const verifiedLegacy=await cli("swap-verify",["--input",measurePath,"--handoff",handoffPath,
      "--report",determinationPath,"--legacy",oldPath]);
    assert.equal(verifiedLegacy.verified,true);

    // 篡改认定后复算必须失败并以 Problem 错误码退出。
    const forged=structuredClone(determination);
    forged.attributions.find((a:{run:string})=>a.run==="APost").actualSpecimen="Cooler1";
    const forgedPath=await put(root,"forged.json",JSON.stringify(forged));
    await assert.rejects(
      run(process.execPath,[cliPath,"swap-verify","--registry",config,"--input",measurePath,
        "--handoff",handoffPath,"--report",forgedPath]),
      (error:Error&{stderr?:string})=>{
        const parsed=JSON.parse(error.stderr??"{}");
        return parsed.error==="swap_proof";
      }
    );

    console.log(JSON.stringify({
      handoffRecords:h1.records.total,duplicates:h1.duplicates,
      cases:issued.confirmed,blocked:issued.blocked,
      cool1Energy:cool1.evaluatedEnergy,cool2Energy:cool2.evaluatedEnergy,
      determination:issued.digest,verified:verified.verified
    }));
  });
}

main().catch(error=>{
  console.error(error);
  process.exitCode=1;
});
