import './codex-runtime/load-server.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
const {estimateProofAttestations}=await import('../src/server/documents/verified-estimate-source.server.ts');

test('only the two original runtime observations can attest the saved source row',async()=>{
  const runtime=await mkdtemp(path.join(tmpdir(),'estimate-proof-'));
  try{
    const jobId='10000000-0000-4000-8000-000000000001';
    const directory=path.join(runtime,'jobs',jobId);
    await mkdir(directory,{recursive:true});
    const ref={unitId:'pdf:1',target:{id:'fragment:table:0:row:1',address:{kind:'table-row',table:0,row:1}},
      inputHash:'a'.repeat(64),image:{sha256:'b'.repeat(64)},scope:{sourceHash:'c'.repeat(64)},
      createdBy:{jobId,profileRevision:1},raw:['first reading','second reading'],value:['40.00','2','20','מטר','52.20.2010']};
    const reading={units:[{unitId:'pdf:1',composition:{proofs:[ref]}}]};
    assert.deepEqual(await estimateProofAttestations(reading,runtime),[]);
    const witnessId='20000000-0000-4000-8000-000000000002';
    for(const [index,raw] of ref.raw.entries()){
      const ordinal=index+1;
      await writeFile(path.join(directory,`fragment-observation-${witnessId}-${ordinal}.json`),JSON.stringify({...ref,ordinal,raw}));
    }
    const receipt=await estimateProofAttestations(reading,runtime);
    assert.equal(receipt.length,1);
    assert.match(receipt[0].proofHash,/^[a-f0-9]{64}$/u);
    const changed=structuredClone(reading);
    changed.units[0].composition.proofs[0].raw[0]='changed reading';
    assert.deepEqual(await estimateProofAttestations(changed,runtime),[]);
  }finally{await rm(runtime,{recursive:true,force:true});}
});
