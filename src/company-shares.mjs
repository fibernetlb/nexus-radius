const wallets=['bandwidth','company','ceo'];
export function currentSplit(db){
  return db.prepare('SELECT revision,started,bandwidth,company,ceo FROM company_share_rules ORDER BY revision DESC LIMIT 1').get()??null;
}

// Allocate whole cents by largest remainder. Equal fractions follow the displayed wallet order.
function allocate(cents,rule){
  const portions=wallets.map(wallet=>{
    const product=BigInt(cents)*BigInt(rule[wallet]);
    return {wallet,cents:Number(product/10000n),remainder:Number(product%10000n)};
  });
  let left=cents-portions.reduce((n,p)=>n+p.cents,0);
  for(const p of portions.sort((a,b)=>b.remainder-a.remainder))if(left>0){p.cents++;left--;}
  return portions;
}

// Called in the transaction that posts a transfer or records an installment.
export function creditShares(db,transferId,receiptId=null){
  const rule=currentSplit(db);
  if(!rule)return;
  const t=db.prepare(`SELECT t.*,r.name reseller FROM reference_money_transfers t JOIN resellers r ON r.id=t.to_reseller_id
    WHERE t.id=? AND t.status='approved' AND t.posted_at IS NOT NULL AND t.kind='transfer' AND t.from_reseller_id IS NULL`).get(transferId);
  if(!t)return;
  const funded=db.prepare('SELECT 1 FROM reference_transfer_funding WHERE transfer_id=?').get(transferId);
  const receipt=funded?db.prepare(`SELECT id,amount_cents,method,created_at FROM reference_transfer_settlements
    WHERE transfer_id=? AND ((? IS NULL AND kind='initial') OR id=?)`).get(transferId,receiptId,receiptId):
    t.payment_status==='paid'?{...t,created_at:t.posted_at}:null;
  if(!receipt||receipt.created_at<rule.started)return;
  const zone=db.prepare('SELECT daily_reset_timezone zone FROM billing_settings WHERE id=1').get().zone;
  const day=new Intl.DateTimeFormat('sv-SE',{timeZone:zone}).format(new Date(receipt.created_at));
  const login=db.prepare(`SELECT email FROM operators o WHERE role='reseller' AND reseller_id=?
    AND NOT EXISTS(SELECT 1 FROM reference_operator_access a WHERE a.operator_id=o.id)
    ORDER BY created_at,id LIMIT 1`).get(t.to_reseller_id)?.email;
  const label=login&&login!==t.reseller?login+' · '+t.reseller:t.reseller;
  const source=(funded?'receipt:':'transfer:')+receipt.id;
  const insert=db.prepare('INSERT INTO company_share_entries VALUES(?,?,?,?,?,?,?,?,?)');
  for(const part of allocate(receipt.amount_cents,rule)){
    if(part.cents)insert.run(source,part.wallet,t.currency,part.cents,day,receipt.created_at,label,receipt.method,rule.revision);
  }
}

export function saveSplit(db,b,actor,fail,audit){
  const revision=currentSplit(db)?.revision??0;
  if(b.revision!==revision)fail(409,'Share percentages changed. Reload Accounting.');
  const values=wallets.map(k=>b[k]);
  if(values.some(n=>!Number.isSafeInteger(n)||n<0||n>10000)||values.reduce((a,b)=>a+b,0)!==10000)
    fail(400,'Enter percentages totaling 100%.');
  db.prepare('INSERT INTO company_share_rules VALUES(?,?,?,?,?,?,?)').run(revision+1,b.id,new Date().toISOString(),...values,actor.id);
  audit(actor,'company.shares.updated',JSON.stringify({revision:revision+1,basis_points:values}));
  return {data:{ok:true}};
}

export function debitShare(db,b,expense,period,fail){
  const rule=currentSplit(db);
  if(!rule)return;
  if(!wallets.includes(b.wallet)||b.split_revision!==rule.revision)fail(409,'Reload Accounting and choose a payment wallet.');
  db.prepare('INSERT INTO company_share_entries VALUES(?,?,?,?,?,?,?,?,?)').run('bill:'+b.id+':'+period,
    b.wallet,expense.currency,-expense.cents,b.paid_on,new Date().toISOString(),expense.payee,expense.category+' · '+period,rule.revision);
}

export function shareReport(db,period){
  const start=period+'-01',end=period+'-32';
  const balances=db.prepare(`SELECT wallet,currency,sum(cents) balance,
    sum(CASE WHEN day<? THEN cents ELSE 0 END) opening,
    sum(CASE WHEN day BETWEEN ? AND ? AND cents>0 THEN cents ELSE 0 END) income,
    sum(CASE WHEN day BETWEEN ? AND ? AND cents<0 THEN -cents ELSE 0 END) paid
    FROM company_share_entries GROUP BY wallet,currency`).all(start,start,end,start,end);
  const entries=db.prepare(`SELECT e.*,r.bandwidth,r.company,r.ceo FROM company_share_entries e
    JOIN company_share_rules r ON r.revision=e.revision WHERE day BETWEEN ? AND ? ORDER BY day DESC,recorded DESC,source`).all(start,end);
  const year=period.slice(0,4);
  const activity=db.prepare(`SELECT wallet,currency,substr(day,1,7) month,
    sum(CASE WHEN cents>0 THEN cents ELSE 0 END) income,
    sum(CASE WHEN cents<0 THEN -cents ELSE 0 END) expenses
    FROM company_share_entries WHERE day BETWEEN ? AND ? GROUP BY wallet,currency,month`)
    .all(year+'-01-01',year+'-12-31');
  for(const b of balances){
    const byMonth=new Map(activity.filter(a=>a.wallet===b.wallet&&a.currency===b.currency).map(a=>[a.month,a]));
    let closing=b.opening;
    for(const a of byMonth.values())if(a.month<period)closing-=a.income-a.expenses;
    const totals={opening:closing,income:0,expenses:0};
    const months=Array.from({length:12},(_,index)=>{
      const month=year+'-'+String(index+1).padStart(2,'0');
      const {income=0,expenses=0}=byMonth.get(month)??{};
      totals.income+=income;
      totals.expenses+=expenses;
      closing+=income-expenses;
      return {month,income,expenses,net:income-expenses,closing};
    });
    b.year={months,...totals,net:totals.income-totals.expenses,closing};
  }
  return {rule:currentSplit(db),balances,entries};
}
