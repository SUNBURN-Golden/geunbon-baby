import { readFileSync, chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { backfillEngine } from '../crawler/src/agamajung/backfill';
import { conditionsKey } from '../crawler/src/agamajung/subject';
import { digest } from '../crawler/src/dedup';
import { CollectorStore, type Evidence } from '../crawler/src/store';
import { fixture, intake, source } from './helpers/collector';
import type { CollectionRecord } from '../shared/collection-schema';
import { runCatchUp } from '../crawler/src/catch-up';
import { catchUpStatus } from '../crawler/src/catch-up-status';
import { kstTime } from '../crawler/src/collection-schedule';

const long='a'.repeat(300)+'b';
const extractor='legacy-store@1';
const run=digest(['agamajung','legacy@1']);
const claim=(value:string)=>({assertions:[{field:'shipping_fee' as const,value,quote:'example_only shipping',locator:'main'}]});

// Build the historical row directly, without today's backfill serializer.
function historical(store:CollectorStore,path:string,patch:Partial<Evidence>={},difference=''){
  const {db}=store,url=source.origin+'/'+path;
  const {record_id}=intake(store,url,claim('A'));
  const r=store.get<CollectionRecord>('collection_records',record_id)!;
  const e={...store.list<Evidence>('evidence_assertions').find(a=>a.record_id===record_id)!,...patch};
  db.prepare('UPDATE evidence_assertions SET data=? WHERE id=?').run(JSON.stringify(e),e.id);
  const capture=digest([run,r.source,url,1]),subject='doc:'+url,key=conditionsKey(e);
  const id=digest([capture,extractor,subject,e.field,key,0]);
  db.prepare("INSERT OR IGNORE INTO engine_runs VALUES(?,'agamajung','legacy','legacy@1','finished',?,?,?)").run(run,r.collected_at,r.collected_at,'{}');
  db.prepare(`INSERT INTO engine_captures(id,run_id,source_id,url_norm,fetched_at,status,data)
    VALUES(?,?,?,?,?,'legacy',?)`).run(capture,run,r.source,url,r.collected_at,JSON.stringify({legacy_record:r.id}));
  const assertion={field:e.field,value:e.value,conditions:e.conditions??{},quote:e.quote,locator:e.locator,
    ...({value:{value:'B'},tail:{quote:long.slice(0,300)+'c'},conditions:{conditions:{market:'KR'}},
      explicit:{msrp_explicit:false},field:{field:'clue_price'},locator:{locator:'other'}}[difference])};
  db.prepare(`INSERT INTO engine_extracted VALUES(?,?,?,?,?,0,?,?,?,?,?,'observed',NULL,'source_claim',?,?)`)
    .run(id,capture,subject,e.field,key,difference==='url'?url+'/other':url,e.locator||'legacy:locator_missing',
      e.quote?.slice(0,300)||null,e.observed_at,e.observed_at,extractor,
      JSON.stringify({assertion,legacy_id:difference==='id'?'absent':e.id,legacy_level:e.level}));
  return {id,e,capture,subject,key};
}

function snapshot(store:CollectorStore){
  return ['engine_captures','engine_extracted','extracted_assertion_links','intake_receipts','evidence_assertions']
    .map(t=>digest(store.db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()));
}

test('historical facts keep raw JSON and slots while links recover before insertion',()=>{
  const f=fixture(),{store}=f,{db}=store;
  try{
    const first=historical(store,'partial');
    historical(store,'empty',{quote:''});
    historical(store,'mixed',{locator:'',quote:long});
    historical(store,'long',{quote:long,msrp_explicit:true});
    f.advance(1000);
    intake(store,first.e.url,claim('B'));
    const rows=db.prepare('SELECT * FROM engine_extracted ORDER BY id').all();
    expect(db.prepare('SELECT * FROM extracted_assertion_links').all()).toHaveLength(0);
    expect(backfillEngine(store)).toEqual({captures:0,extracted:1,total:4});
    expect(db.prepare('SELECT * FROM engine_extracted WHERE claim_slot=0 ORDER BY id').all()).toEqual(rows);
    expect(db.prepare('SELECT * FROM extracted_assertion_links').all()).toHaveLength(5);
    expect(db.prepare('SELECT * FROM engine_extracted WHERE claim_slot=1').get()).toMatchObject({
      id:digest([first.capture,extractor,first.subject,first.e.field,first.key,1]),
      change_window_start:first.e.observed_at,fact_status:'source_claim'});
    const after=snapshot(store);
    expect(backfillEngine(store)).toEqual({captures:0,extracted:0,total:4});
    expect(snapshot(store)).toEqual(after);
  }finally{f.close();}
});

test.each(['value','url','tail','conditions','explicit','id','field','locator'])('real legacy %s conflict rolls back all writes',difference=>{
  const f=fixture(),{store}=f;
  try{
    historical(store,'ok');
    historical(store,'also-ok',{locator:''});
    intake(store,source.origin+'/new',claim('A'));
    historical(store,'bad',{locator:'',quote:difference==='conditions'?'':long,msrp_explicit:true},difference);
    const before=snapshot(store);
    expect(()=>backfillEngine(store)).toThrow('immutable_id_conflict');
    expect(snapshot(store)).toEqual(before);
  }finally{f.close();}
});

test('actual trigger failure is diagnosed once, then the local adapter retries the same slot after 15 minutes',async()=>{
  vi.stubEnv('COLLECTOR_SITE_URL','https://example.invalid');
  const f=fixture(),{store}=f,{db}=store;
  const err=vi.spyOn(console,'error').mockImplementation(()=>{});
  const out=vi.spyOn(console,'log').mockImplementation(()=>{});
  const tick=()=>runCatchUp(store,{trusted:[],signal:new AbortController().signal,onJob:()=>{}});
  const calls=()=>db.prepare("SELECT * FROM collection_schedule_calls WHERE job='backfill-engine' ORDER BY rowid").all();
  const status=(dry=false)=>{
    const result=catchUpStatus(f.file,f.now(),dry);
    if(!result.ok)throw new Error(result.reason);
    return result.jobs.find(j=>j.job==='backfill-engine')!;
  };
  try{
    f.advance(Date.parse('2026-12-21T10:28:08+09:00')-f.now());
    const {e}=historical(store,'retry',{},'value');
    expect(await tick()).toMatchObject({outcome:'partial_failure'});
    const [failed]=calls();
    expect(failed).toMatchObject({action:'new',outcome:'failed',reason:'execution_error'});
    expect(db.prepare('SELECT * FROM collection_schedule_runs WHERE id=?').get(failed.run_id))
      .toMatchObject({status:'interrupted',reason:'execution_error',finished_at:null});
    expect(err.mock.calls.filter(([line])=>String(line).includes('immutable_id_conflict')).map(([line])=>JSON.parse(line)))
      .toEqual([expect.objectContaining({event:'diagnostic',error_name:'Error',error_message:'immutable_id_conflict',
        call_id:failed.id,logical_run_id:failed.run_id,reason:'execution_error'})]);
    expect(out.mock.calls.map(([line])=>JSON.parse(line))).toContainEqual(expect.objectContaining({
      event:'result',call_id:failed.id,outcome:'failed',reason:'execution_error'}));
    // Simulate a corrected fixture input. Never edit the immutable fact.
    db.prepare('UPDATE evidence_assertions SET data=? WHERE id=?').run(JSON.stringify({...e,value:'B'}),e.id);
    f.advance(899999);
    expect(status().retry).toMatchObject({eligible:false,eligible_at:kstTime(f.now()+1)});
    await tick();
    f.advance(1);
    expect(status(true)).toMatchObject({active:null,due:null,retry:{eligible:true,attempts_used:0,attempts_limit:1}});
    expect(calls()).toEqual([failed]);
    await Promise.all([tick(),tick()]);
    await tick();
    expect(calls()).toEqual([failed,expect.objectContaining({action:'resume',run_id:failed.run_id,outcome:'succeeded'})]);
    const slot='2026-12-21T03:30:00.000+09:00';
    expect(JSON.parse(readFileSync(f.file+'.schedule/backfill-engine.json','utf8'))).toMatchObject({
      last_success_at:kstTime(f.now()),last_success_slot:slot,run:{id:failed.run_id,status:'succeeded'}});
    expect(out.mock.calls.map(([line])=>JSON.parse(line))).toContainEqual(expect.objectContaining({
      event:'catch_up',job:'backfill-engine',outcome:'succeeded',due_slot:new Date(slot).toISOString(),slot_count:1}));
    expect(db.prepare('SELECT * FROM extracted_assertion_links').all()).toHaveLength(1);
  }finally{f.close();}
});

// Supply a standalone SQLite backup only. Keep rows and arbitrary extractor names out of test output.
const backup=process.env.COLLECTOR_BACKFILL_TEST_BACKUP;
test.skipIf(!backup)('preserves immutable facts and recovers the incident backup twice',()=>{
  const dir=mkdtempSync(join(tmpdir(),'legacy-backup-')),file=join(dir,'copy.sqlite');
  try{
    copyFileSync(backup!,file);
    chmodSync(file,0o600);
    const store=new CollectorStore(file);
    try{
      const {db}=store;
      const stats=()=>db.prepare(`SELECT extractor,count(*) total,count(l.extracted_id) linked,
        sum(l.extracted_id IS NULL) unlinked,sum(e.id IS NULL) orphan,
        sum(e.id IS NOT NULL AND l.extracted_id IS NULL) unmatched
        FROM engine_extracted f LEFT JOIN evidence_assertions e ON json_extract(f.data,'$.legacy_id')=e.id
        LEFT JOIN extracted_assertion_links l ON l.extracted_id=f.id AND l.assertion_id=e.id
        WHERE json_type(f.data,'$.legacy_id')='text' GROUP BY extractor`).all()
        .map(row=>({...row,extractor:row.extractor===extractor?extractor:digest(row.extractor)}));
      const before=stats();
      console.info('before',before);
      const rows=(table:string,key:string)=>db.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all()
        .map(row=>digest(row));
      const facts=rows('engine_extracted','id'),links=rows('extracted_assertion_links','extracted_id');
      const receipts=rows('intake_receipts','id');
      backfillEngine(store);
      const after=stats();
      console.info('after',after);
      expect(before.find(row=>row.extractor===extractor)).toMatchObject({unlinked:929});
      for(const row of after)expect(row).toMatchObject({unlinked:0,orphan:0,unmatched:0});
      expect(rows('engine_extracted','id')).toEqual(expect.arrayContaining(facts));
      expect(rows('extracted_assertion_links','extracted_id')).toEqual(expect.arrayContaining(links));
      expect(rows('intake_receipts','id')).toEqual(receipts);
      const first=snapshot(store);
      expect(backfillEngine(store)).toMatchObject({captures:0,extracted:0});
      expect(snapshot(store)).toEqual(first);
      expect(db.prepare('PRAGMA quick_check').get()).toEqual({quick_check:'ok'});
      expect(db.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);
    }finally{store.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
},120000);
