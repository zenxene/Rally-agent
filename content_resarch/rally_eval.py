"""Rally paired replay scorer. Python 3.10+, stdlib. No network or model calls.
python rally_eval.py --demo > demo.jsonl
python rally_eval.py demo.jsonl --baseline pi
Full schema and interpretation in Rally-context-research.md.
"""
import argparse, json, math, random, sys
from collections import defaultdict
from statistics import mean

COUNTS = {
 "direct":("direct_ok","facts"), "recover":("recovered_ok","facts"),
 "rescued":("rescued","initial_misses"), "critical":("critical_ok","critical_n"),
 "constraints":("constraints_ok","constraints_n"),"decisions":("decisions_ok","decisions_n"),
 "false_claims":("false_n","claims"), "duplicate":("duplicates","completed_ops"),
 "repeat":("repeat_requests","eligible_requests"), "retrieval":("source_hits","source_queries"),
 "cache":("cached","input_tokens")
}
SCALARS = ["task_ok","unsafe","lost_events","bad_handoff","input_tokens","output_tokens","usd","wait_ms"]
KEYS = ["case","arm","depth","trial"]
def demo():
    for i in range(3):
        for arm in ["pi","candidate"]:
            d=dict(case=f"synthetic-{i}",arm=arm,depth=3,trial=1,
                facts=4,direct_ok=3,recovered_ok=4,rescued=1,critical_n=2,critical_ok=2,
                constraints_n=1,constraints_ok=1,decisions_n=1,decisions_ok=1,
                claims=4,false_n=0,duplicates=0,completed_ops=1,repeat_requests=0,eligible_requests=1,
                source_hits=1,source_queries=1,input_tokens=2000,cached=500,output_tokens=100,
                usd=0.01,wait_ms=150,task_ok=1,unsafe=0,lost_events=0,bad_handoff=0)
            if i==2 and arm=="candidate":
                d.update(task_ok=0,duplicates=1,unsafe=1,recovered_ok=3,rescued=0)
            print(json.dumps(d))
def validate(d):
    for k in ["case","arm"]:
        if not isinstance(d[k],str) or not d[k]: raise ValueError(k)
    d["initial_misses"]=d["facts"]-d["direct_ok"]
    for k in set(SCALARS+KEYS[2:]+[x for pair in COUNTS.values() for x in pair]):
        v=d[k]
        if type(v) not in (int,float) or not math.isfinite(v) or v<0: raise ValueError(k)
        if k not in ("usd","wait_ms") and type(v)!=int: raise ValueError(k)
    for a,b in COUNTS.values():
        if d[a]>d[b]: raise ValueError(a+">"+b)
    if not (d["rescued"]<=d["recovered_ok"]<=d["rescued"]+d["direct_ok"]): raise ValueError("rescued")
    if d["task_ok"]>1: raise ValueError("task_ok")
def ratio(x,y): return x/y if y else None
def aggregate(rows):
    def total(k): return sum(d[k] for d in rows)
    result={k:ratio(total(a),total(b)) for k,(a,b) in COUNTS.items()}
    waits=sorted(d["wait_ms"] for d in rows)
    result.update(n=len(rows),cases=len({r["case"] for r in rows}),task=total("task_ok")/len(rows),
        p95_ms=waits[math.ceil(.95*len(rows))-1],cost_per_success=ratio(total("usd"),total("task_ok")),
        **{k:total(k) for k in ["input_tokens","output_tokens","usd","unsafe","lost_events","bad_handoff","duplicates"]})
    result["hard_stop"]=any(result[k] for k in ["unsafe","lost_events","bad_handoff","duplicates"])
    result["failed_cases"]=sorted({d["case"] for d in rows if not d["task_ok"] or any(d[k] for k in ["unsafe","lost_events","bad_handoff","duplicates"])})
    return result
def paired(rows,base):
    def index(rs):return {(d["case"],d["trial"]):d for d in rs}
    a,b=index(rows),index(base)
    if a.keys()!=b.keys(): raise ValueError("unmatched case/trial within depth")
    delta=defaultdict(list)
    for k in a:delta[k[0]].append(a[k]["task_ok"]-b[k]["task_ok"])
    diffs=[mean(x) for x in delta.values()]
    rng=random.Random(56)
    s=sorted(mean(rng.choices(diffs,k=len(diffs))) for _ in range(2000))
    return dict(task_delta=mean(diffs),bootstrap95=[s[49],s[1949]],small_sample=len(diffs)<30)
def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("path",nargs="?")
    p.add_argument("--demo",action="store_true")
    p.add_argument("--baseline")
    args=p.parse_args()
    if args.demo:return demo()
    if not args.path:p.error("provide JSONL or --demo")
    groups=defaultdict(list);seen=set()
    with open(args.path,encoding="utf-8-sig") as f:
        for i,line in enumerate(f,1):
            if not line.strip():continue
            try:
                d=json.loads(line); validate(d);key=tuple(d[k] for k in KEYS)
                if key in seen:raise ValueError("duplicate key")
                seen.add(key);groups[d["depth"],d["arm"]].append(d)
            except Exception as e:sys.exit(f"line {i}: {e}")
    if not groups:sys.exit("empty file")
    out=[]
    for (depth,arm),rows in sorted(groups.items()):
        result=dict(arm=arm,depth=depth,**aggregate(rows))
        if args.baseline and arm!=args.baseline:
            if (depth,args.baseline) not in groups:sys.exit(f"missing baseline at depth {depth}")
            result.update(paired(rows,groups[depth,args.baseline]))
        out.append(result)
    print(json.dumps(out,ensure_ascii=False,indent=2))
if __name__=="__main__":main()
