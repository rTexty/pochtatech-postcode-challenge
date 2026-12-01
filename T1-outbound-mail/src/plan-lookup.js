import {norm} from './routing.js';

export function projectedRows(db,planId,facts){
 return db.prepare(`SELECT * FROM plan_row
   WHERE planId=? AND route_norm(office)=? AND route_norm(kind)=?
   AND route_norm(category)=? AND route_norm(method)=? ORDER BY rowId`)
   .all(planId,norm(facts.office),norm(facts.kind),norm(facts.category),norm(facts.method));
}
