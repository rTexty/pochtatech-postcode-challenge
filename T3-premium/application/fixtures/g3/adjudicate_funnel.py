"""Audit first-cycle purchases and renewals per assigned unit using the fictional ledgers."""
from pathlib import Path
import json,sys
p=Path(__file__).resolve().parent;sys.path.insert(0,str(p.parents[3]/'control/g3_bench'))
from run import isolated_policy

def first_cycle(events,cutoff):
    grouped={}
    for unit,kind,day in events:
        if not unit or type(day) is not int:raise ValueError('missing identity or event day')
        if day<=cutoff:
            grouped.setdefault(unit,{}).setdefault(kind,set()).add(day)
    totals={k:0 for k in ('assigned','exposed','started','gross_buyers','net_buyers','gross_buyers_exposed','net_buyers_exposed','mature','on_time','late','canceled','activated','redeemed')}
    for by in grouped.values():
        if not by.get('assigned'):continue
        start=min(by['assigned']);totals['assigned']+=1
        inside=lambda k,lo,hi:any(lo<=d<=hi for d in by.get(k,set()))
        totals['exposed']+=inside('render',start,start+30)
        totals['started']+=inside('initiate',start,start+30)
        dates=[d for d in by.get('settle',set()) if start<=d<=start+30]
        if not dates:continue
        paid=min(dates);due=paid+30;grace=due+7
        totals['gross_buyers']+=1
        retained=not inside('refund',paid,cutoff)
        totals['net_buyers']+=retained
        exposed_before_purchase=inside('render',start,paid)
        totals['gross_buyers_exposed']+=exposed_before_purchase
        totals['net_buyers_exposed']+=exposed_before_purchase and retained
        totals['canceled']+=inside('cancel',paid,cutoff)
        totals['activated']+=inside('activate',paid,due)
        totals['redeemed']+=inside('redeem',paid,due)
        if grace<=cutoff:
            totals['mature']+=1
            timely=inside('renew',due,grace)
            totals['on_time']+=timely
            totals['late']+=not timely and inside('renew',grace+1,cutoff)
    return totals

events=json.loads((p.parents[3]/'control/g3_bench/worksheets/funnel.json').read_text())['events']
one=[('X','assigned',0),('X','render',1),('X','settle',1),('X','settle',1),('X','renew',40)]
with isolated_policy(p/'policy.py') as policy:
    types=['assignment','delivered','purchase','purchase','renewal_due','late_renewal']
    original=policy(dict(kind='funnel',events=[dict(unit='X',type=k) for k in types]),'menu')
correct=first_cycle(one,80);six=first_cycle(events,80)
assert (original['purchase_numerator'],original['purchase_denominator'],original['renewal_numerator'],original['renewal_denominator'])==(2,1,1,1)
assert (correct['gross_buyers'],correct['assigned'],correct['on_time'],correct['mature'],correct['late'])==(1,1,0,1,1)
assert (six['assigned'],six['exposed'],six['gross_buyers'],six['net_buyers'],six['on_time'],six['mature'],six['late'])==(6,5,3,2,1,3,1)
assert first_cycle(one+[('X','settle',2)],80)==correct
assert first_cycle(one,20)['mature']==0
two=first_cycle(one+[('Y','assigned',0),('Y','settle',1)],80)
assert (two['assigned'],two['exposed'],two['gross_buyers'],two['gross_buyers_exposed'])==(2,1,2,1)
assert (six['gross_buyers_exposed'],six['net_buyers_exposed'])==(3,2)
print(json.dumps(dict(one_buyer_original=original,one_buyer_corrected=correct,six_units_corrected=six,two_units_missing_render=two),indent=2))

