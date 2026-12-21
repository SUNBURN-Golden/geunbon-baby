import { checkedDirectory, checkedFile } from '../storage-guard.mjs';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CollectorStore, requireThat } from './store';
import type { DatabaseSync } from 'node:sqlite';
import { dueSlots, type JobSchedule, JOBS, kstTime, type CollectionJob, type SlotBatch } from './collection-schedule';
export type LogicalRun={id:string;job:CollectionJob;version:string|null;first_slot:number|null;target_slot:number|null;slot_count:number;engine_key:string|null;engine_origin:string|null;engine_id:string|null;seeded:number;status:string;reason:string;next_at:number|null;created_at:number;finished_at:number|null};
// Also used by the read-only status command. Only a completed, failed first
// call proves an execution error. Process loss and ambiguous ownership do not.
export function backfillRetry(db:DatabaseSync, schedule:JobSchedule, now:number, graceMs=0) {
  if(schedule.job!=='backfill-engine'||!schedule.enabled)return;
  const slot=dueSlots(schedule,now)!;
  const row=db.prepare(`SELECT r.*, c.id AS failed_call_id, c.ended_at AS failed_at,
      EXISTS(SELECT 1 FROM collection_schedule_calls WHERE run_id=r.id AND action='resume') AS attempts_used
    FROM collection_schedule_runs r JOIN collection_schedule_calls c ON c.run_id=r.id AND c.job=r.job
    WHERE r.job=? AND r.target_slot=? AND r.version=? AND r.first_slot IS NOT NULL
      AND r.status='interrupted' AND r.reason='execution_error'
      AND r.engine_key IS NULL AND r.engine_id IS NULL AND r.engine_origin IS NULL AND r.seeded=0
      AND c.action='new' AND c.source='scheduled' AND c.outcome='failed' AND c.reason='execution_error'
      AND typeof(c.ended_at)='integer' AND c.ended_at>=c.started_at AND c.ended_at>=r.target_slot
      AND NOT EXISTS(SELECT 1 FROM collection_schedule_calls WHERE run_id=r.id
        AND (outcome='interrupted' OR (action='new' AND id<>c.id)))
      AND NOT EXISTS(SELECT 1 FROM collection_schedule_runs WHERE job=r.job
        AND (status IN ('intent','running','pending','halted') OR target_slot>r.target_slot))`)
    .get(schedule.job,slot.target,slot.version) as (LogicalRun & {failed_call_id:string;failed_at:number;attempts_used:number})|undefined;
  if(!row)return;
  const {failed_call_id,failed_at,attempts_used,...run}=row;
  const eligible_at=Math.max(failed_at+15*60_000,slot.target+graceMs);
  return {run,failed_call_id,failed_at,eligible_at,attempts_used,attempts_limit:1,
    eligible:attempts_used===0 && now>=eligible_at};
}

export class ScheduleState {
  constructor(readonly store:CollectorStore){}
  claimBackfillRetry(schedule:JobSchedule,runId:string,callId:string) {
    return this.store.transaction(()=>{
      const retry=backfillRetry(this.store.db,schedule,this.store.now());
      if(!retry?.eligible || retry.run.id!==runId)return;
      const claim=this.store.db.prepare(`UPDATE collection_schedule_calls SET run_id=?,action='resume'
        WHERE id=? AND job=? AND action='skip' AND run_id IS NULL AND outcome='running' AND source='scheduled'`)
        .run(runId,callId,schedule.job);
      requireThat(claim.changes===1,'call_history_unavailable');
      this.store.db.prepare(`UPDATE collection_schedule_runs SET status='running',reason='started',
        next_at=NULL,finished_at=NULL WHERE id=?`).run(runId);
      return this.get(runId);
    });
  }
  active(job:CollectionJob){return this.store.db.prepare("SELECT * FROM collection_schedule_runs WHERE job=? AND status IN ('intent','running','pending','halted') ORDER BY engine_id IS NULL,created_at,id LIMIT 1").get(job) as LogicalRun|undefined;}
  byEngine(id:string){return this.store.db.prepare('SELECT * FROM collection_schedule_runs WHERE engine_id=?').get(id) as LogicalRun|undefined;}
  get(id:string){return this.store.db.prepare('SELECT * FROM collection_schedule_runs WHERE id=?').get(id) as LogicalRun;}
  watermark(job:CollectionJob){return (this.store.db.prepare('SELECT max(target_slot) at FROM collection_schedule_results WHERE job=?').get(job) as {at:number|null}).at??undefined;}
  exhausted(job:CollectionJob){return this.store.db.prepare("SELECT * FROM collection_schedule_runs WHERE job=? AND status='exhausted' ORDER BY created_at DESC LIMIT 1").get(job) as LogicalRun|undefined;}
  create(job:CollectionJob,batch:SlotBatch|undefined,engineKey:string|null,id=randomUUID()){
    this.store.transaction(()=>this.store.db.prepare("INSERT INTO collection_schedule_runs(id,job,version,first_slot,target_slot,slot_count,engine_key,status,reason,created_at) VALUES(?,?,?,?,?,?,?,'intent','claimed',?)").run(id,job,batch?.version??null,batch?.first??null,batch?.target??null,batch?.count??0,engineKey,this.store.now()));
    return this.get(id);
  }
  adopt(job:CollectionJob,engineId:string){
    const id=randomUUID();
    this.store.transaction(()=>this.store.db.prepare("INSERT INTO collection_schedule_runs(id,job,slot_count,engine_key,engine_id,engine_origin,seeded,status,reason,created_at) VALUES(?,?,0,?,?,'legacy_unassigned',1,'intent','claimed',?)").run(id,job,engineId,engineId,this.store.now()));
    return this.get(id);
  }
  // A recovered call has an observation time, never a fabricated process end time.
  recoverCalls(job:CollectionJob){return this.store.transaction(()=>{
    const rows=this.store.db.prepare("SELECT id,run_id,source,started_at,expected_slot,schedule_version FROM collection_schedule_calls WHERE job=? AND ended_at IS NULL AND outcome='running'").all(job) as {id:string;run_id:string|null;source:'manual'|'scheduled';started_at:number;expected_slot:number|null;schedule_version:string|null}[];
    this.store.db.prepare("UPDATE collection_schedule_calls SET outcome='interrupted',reason='owner_gone',observed_at=? WHERE job=? AND ended_at IS NULL AND outcome='running'").run(this.store.now(),job);return rows;
  });}
  call(id:string,job:CollectionJob,source:'manual'|'scheduled',action:'new'|'resume'|'skip'|'dry_run',started:number,run?:LogicalRun,expected?:{target:number;version:string}){
    this.store.transaction(()=>this.store.db.prepare("INSERT INTO collection_schedule_calls(id,job,source,run_id,action,started_at,expected_slot,schedule_version,outcome,reason) VALUES(?,?,?,?,?,?,?,?,'running','started')").run(id,job,source,run?.id??null,action,started,expected?.target??null,expected?.version??null));
  }
  endCall(id:string,outcome:string,reason:string,counts:Record<string,unknown>={engine:null,invocation:null}){this.store.transaction(()=>this.store.db.prepare('UPDATE collection_schedule_calls SET ended_at=?,outcome=?,reason=?,counts=? WHERE id=?').run(this.store.now(),outcome,reason,JSON.stringify(counts),id));}
  update(id:string,status:string,reason:string,nextAt:number|null=null,finishedAt:number|null=null){this.store.transaction(()=>this.store.db.prepare('UPDATE collection_schedule_runs SET status=?,reason=?,next_at=?,finished_at=? WHERE id=?').run(status,reason,nextAt,finishedAt,id));}
  bindFrontier(run:LogicalRun,batch?:SlotBatch) {
    if (run.target_slot === null) return run;
    const target = batch?.version === run.version && batch.target > run.target_slot ? batch : undefined;
    this.store.transaction(() => this.store.db.prepare(`INSERT INTO collection_schedule_batches(run_id,target_slot,slot_count)
      VALUES (?,?,?) ON CONFLICT(run_id) DO UPDATE SET target_slot=max(target_slot,excluded.target_slot),
      slot_count=max(slot_count,excluded.slot_count)`).run(run.id,target?.target ?? run.target_slot,
        run.slot_count + (target?.count ?? 0)));
    return this.store.db.prepare('SELECT * FROM collection_schedule_results WHERE id=?').get(run.id) as LogicalRun;
  }
  summary(job:CollectionJob){
    const success=this.store.db.prepare("SELECT target_slot,success_at AS finished_at FROM collection_schedule_results WHERE job=? AND target_slot IS NOT NULL AND success_at IS NOT NULL ORDER BY target_slot DESC LIMIT 1").get(job) as {target_slot:number;finished_at:number}|undefined;
    // Synthetic evaluation rows (lock contention or another job's active run) must
    // not shadow the last real invocation in the per-job summary.
    const call=this.store.db.prepare("SELECT id,run_id,source,action,started_at,ended_at,observed_at,outcome,reason,counts,expected_slot,schedule_version FROM collection_schedule_calls WHERE job=? AND NOT (action='skip' AND (reason LIKE 'run_lock%' OR reason='slot_waiting_active_run')) ORDER BY started_at DESC,rowid DESC LIMIT 1").get(job) as Record<string,unknown>|undefined;
    // Recovery can be created after a parked intent; report the run most recently invoked.
    const lastRun=this.store.db.prepare('SELECT run_id FROM collection_schedule_calls WHERE job=? AND run_id IS NOT NULL ORDER BY rowid DESC LIMIT 1').get(job) as {run_id:string}|undefined;
    const run=typeof call?.run_id==='string'?this.store.db.prepare('SELECT * FROM collection_schedule_results WHERE id=?').get(call.run_id) as LogicalRun:this.active(job)??(lastRun?this.get(lastRun.run_id):this.store.db.prepare('SELECT * FROM collection_schedule_runs WHERE job=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(job) as LogicalRun|undefined);
    const time=(v:unknown)=>typeof v==='number'?kstTime(v):null;
    return {job,last_success_at:time(success?.finished_at),last_success_slot:time(success?.target_slot),run:run?{...run,created_at:time(run.created_at),first_slot:time(run.first_slot),target_slot:time(run.target_slot),finished_at:time(run.finished_at),next_at:time(run.next_at)}:null,call:call?{...call,started_at:time(call.started_at),ended_at:time(call.ended_at),observed_at:time(call.observed_at),expected_slot:time(call.expected_slot),counts:JSON.parse(String(call.counts))}:null};
  }
  writeSummary(job:CollectionJob,phase:'claim'|'summary'|'finish'='summary'){
    requireThat(JOBS.includes(job),'schedule_job');
    const dir=`${this.store.file}.schedule`;
    checkedDirectory(dir, 'schedule', phase);
    const path = join(dir, `${job}.json`);
    checkedFile(path, 'schedule', phase);
    const tmp=join(dir,`.${randomUUID()}.tmp`),fd=openSync(tmp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    try{
      try{writeFileSync(fd,JSON.stringify(this.summary(job))+'\n');fsyncSync(fd);}finally{closeSync(fd);}
      renameSync(tmp,path);const d=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{fsyncSync(d);}finally{closeSync(d);}
    }finally{rmSync(tmp,{force:true});}
  }
}
