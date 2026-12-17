import {serviceInvoiceAmount} from './billing-term.mjs';

export const COMMISSION_SCHEMA=`
CREATE TABLE IF NOT EXISTS reseller_commissions(
 seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, event_id TEXT NOT NULL UNIQUE,
 invoice_id TEXT NOT NULL REFERENCES invoices(id), subscriber_id TEXT NOT NULL REFERENCES subscribers(id),
 reseller_id TEXT NOT NULL REFERENCES resellers(id), parent_id TEXT NOT NULL REFERENCES resellers(id),
 operator_id TEXT NOT NULL REFERENCES operators(id), plan_id TEXT NOT NULL REFERENCES plans(id),
 kind TEXT NOT NULL CHECK(kind IN ('activation','renewal','upgrade','downgrade','refund')),
 gross_cents INTEGER NOT NULL, base_cents INTEGER NOT NULL,
 commission_cents INTEGER NOT NULL CHECK(commission_cents=gross_cents-base_cents),
 currency TEXT NOT NULL CHECK(length(currency)=3), wallet_entry_id TEXT UNIQUE REFERENCES reference_wallet_entries(id),
 parent_rate_cents INTEGER NOT NULL CHECK(parent_rate_cents BETWEEN 0 AND 1000000000),
 created_at TEXT NOT NULL, CHECK(reseller_id<>parent_id), CHECK((commission_cents=0)=(wallet_entry_id IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS commission_by_parent ON reseller_commissions(parent_id,created_at);
CREATE INDEX IF NOT EXISTS commission_by_invoice ON reseller_commissions(invoice_id,seq);
CREATE TRIGGER IF NOT EXISTS commissions_no_edit BEFORE UPDATE ON reseller_commissions BEGIN SELECT RAISE(ABORT,'Commission entries are immutable'); END;
CREATE TRIGGER IF NOT EXISTS commissions_no_delete BEFORE DELETE ON reseller_commissions BEGIN SELECT RAISE(ABORT,'Commission entries are immutable'); END;
`;
export function createCommissions(ctx) {
  const {get,run,fail,randomId,iso,audit}=ctx;
  // Commission belongs to the direct parent of the selling reseller. Only
  // service purchases paid by that reseller's wallet can earn it.
  function basis(reseller,plan,currency,fullRate) {
    if(!reseller)return null;
    const parent=get('SELECT parent_reseller_id id FROM reference_reseller_profiles WHERE reseller_id=? AND deleted_at IS NULL',reseller)?.id;
    if(!parent)return null;
    const policy=get("SELECT payload_json FROM reference_settings WHERE section='user-policies'");
    if(!policy||JSON.parse(policy.payload_json).pay_parent_commissions!==true)return null;
    return rate(parent,plan,currency,fullRate);
  }
  function rate(parent,plan,currency,fullRate){
    const record=get(`SELECT r.name,COALESCE(rs.price_cents,p.price_cents) price,
      COALESCE(rs.currency,p.currency) currency,rs.enabled,rs.deleted_at
      FROM resellers r JOIN plans p ON p.id=?
      LEFT JOIN reseller_services rs ON rs.reseller_id=r.id AND rs.plan_id=p.id
      LEFT JOIN reference_reseller_profiles rp ON rp.reseller_id=r.id
      WHERE r.id=? AND r.status='active' AND rp.deleted_at IS NULL`,plan,parent);
    if(!record||record.deleted_at||record.enabled===0||record.currency!==currency)
      fail(409,'Review the parent reseller and its service price in this currency.');
    if(!Number.isSafeInteger(record.price)||record.price<0||record.price>fullRate)
      fail(409,'The parent service cost must be no higher than the reseller charge.');
    return {parent_id:parent,name:record.name,price:record.price};
  }
  function wallet(parent,currency){
    return get(`SELECT a.id,COALESCE(SUM(e.amount_cents),0) balance FROM reference_wallet_accounts a
      LEFT JOIN reference_wallet_entries e ON e.account_id=a.id WHERE a.owner_kind='reseller' AND a.owner_id=? AND a.currency=? GROUP BY a.id`,parent,currency);
  }
  function write({actor,invoice,owner,parent,plan,kind,event,gross,base,price}){
    const amount=gross-base,id=randomId(),stamp=iso(),entry=amount?randomId():null;
    if(!Number.isSafeInteger(amount)||Math.abs(amount)>1000000000)fail(409,'Invalid commission amount');
    if(amount){
      let account=wallet(parent,invoice.currency);
      if(!account){
        account={id:randomId(),balance:0};
        run("INSERT INTO reference_wallet_accounts VALUES(?,'reseller',?,?,0,?)",account.id,parent,invoice.currency,stamp);
      }
      const next=account.balance+amount;
      if(amount<0 && next<0)fail(409,'Insufficient parent wallet funds to reverse the commission. No changes were applied.');
      if(!Number.isSafeInteger(next)||next>9000000000000)fail(409,'Commission would exceed the wallet limit');
      // The wallet's invoice_id is reserved for payer-side refunds. This
      // ledger holds the link to each service invoice on the receiver side.
      run(`INSERT INTO reference_wallet_entries(id,account_id,amount_cents,balance_after_cents,type,operation_id,transfer_id,invoice_id,note,operator_id,created_at)
        VALUES(?,?,?,?,?,?,NULL,NULL,?,?,?)`,entry,account.id,amount,next,amount>0?'commission':'commission_reversal','commission:'+event,
        'Service commission · '+kind+' · '+id,actor.id,stamp);
      run('UPDATE reference_wallet_accounts SET revision=revision+1 WHERE id=?',account.id);
    }
    run(`INSERT INTO reseller_commissions(id,event_id,invoice_id,subscriber_id,reseller_id,parent_id,operator_id,plan_id,kind,
       gross_cents,base_cents,commission_cents,currency,wallet_entry_id,parent_rate_cents,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,id,event,invoice.id,invoice.subscriber_id,owner,parent,actor.id,plan,kind,gross,base,amount,invoice.currency,entry,price,stamp);
    if(amount)audit(actor,'Reseller commission',kind+' · '+amount+' '+invoice.currency+' cents · '+id,parent);
  }
  function onSale({actor,sub,invoice}){
    if(!sub.reseller_id||!invoice.amount_cents)return;
    const payer=get(`SELECT a.owner_id FROM reference_wallet_entries e JOIN reference_wallet_accounts a ON a.id=e.account_id
      WHERE e.invoice_id=? AND e.type='invoice_payment' AND a.owner_kind='reseller' AND a.currency=? AND e.amount_cents=?`,
      invoice.id,invoice.currency,-invoice.amount_cents);
    if(payer?.owner_id!==sub.reseller_id)return;
    const terms=JSON.parse(invoice.billing_terms_json||'{}'),fullRate=terms.service_price_cents??invoice.amount_cents;
    const info=basis(sub.reseller_id,invoice.plan_id,invoice.currency,fullRate);
    if(!info)return;
    const base=serviceInvoiceAmount(info.price,terms);
    if(base>invoice.amount_cents)fail(409,'The parent service cost exceeds this purchase.');
    const renewal=get("SELECT 1 paid FROM invoices WHERE subscriber_id=? AND kind='service' AND status='paid' AND id<>? LIMIT 1",sub.id,invoice.id);
    write({actor,invoice,owner:sub.reseller_id,parent:info.parent_id,plan:invoice.plan_id,kind:renewal?'renewal':'activation',
      event:'sale:'+invoice.id,gross:invoice.amount_cents,base,price:info.price});
  }
  function state(id){
    const last=get("SELECT * FROM reseller_commissions WHERE invoice_id=? AND kind<>'refund' ORDER BY seq DESC LIMIT 1",id);
    if(!last)return null;
    const totals=get('SELECT SUM(gross_cents) gross,SUM(commission_cents) commission FROM reseller_commissions WHERE invoice_id=?',id);
    return {...last,...totals};
  }
  function adjustment(q){
    const trace=state(q.invoice_id);
    if(!trace)return null;
    const current=get('SELECT parent_reseller_id parent FROM reference_reseller_profiles WHERE reseller_id=?',q.reseller_id);
    if(trace.reseller_id!==q.reseller_id||trace.parent_id!==current?.parent||trace.plan_id!==q.from_plan_id)
      fail(409,'The parent or service has changed. Review this sale before applying a credit.');
    const info=rate(trace.parent_id,q.to_plan_id,q.currency,q.to_price_cents);
    const gross=q.debit_cents-q.credit_cents;
    const diff=info.price-trace.parent_rate_cents;
    const base=gross===0?0:Math.sign(diff)*Math.floor((Math.abs(diff)*q.remaining_days+Math.floor(q.cycle_days/2))/q.cycle_days);
    const amount=gross-base;
    if(trace.commission+amount<0||trace.commission+amount>trace.gross+gross)fail(409,'Service adjustment exceeds the remaining commission. Review the reseller prices.');
    return {info,gross,base,amount};
  }
  function preview(q){
    const a=adjustment(q);
    if(!a||!a.amount)return null;
    const can_apply=a.amount>=0||(wallet(a.info.parent_id,q.currency)?.balance??0)>=-a.amount;
    return {parent_reseller_id:a.info.parent_id,parent_name:a.info.name,credit_cents:Math.max(0,a.amount),debit_cents:Math.max(0,-a.amount),currency:q.currency,can_apply};
  }
  function onChange(q){
    const a=adjustment(q);
    if(a)write({actor:q.actor,invoice:q.invoice,owner:q.reseller_id,parent:a.info.parent_id,plan:q.to_plan_id,
      kind:q.direction==='downgrade'?'downgrade':'upgrade',event:'change:'+q.change_id,gross:a.gross,base:a.base,price:a.info.price});
  }
  function onRefund({actor,invoice,receiptId,amount_cents}){
    const t=state(invoice.id);
    if(!t)return;
    if(t.gross<amount_cents||t.gross<=0)fail(409,'Refund exceeds this service purchase after prior adjustments.');
    // Round the remaining base cost independently, including when an invoice
    // is refunded over several receipts. Use integer math through the last cent.
    const d=BigInt(t.gross),b=BigInt(t.gross-t.commission);
    const base=Number((b*BigInt(amount_cents)+d/2n)/d);
    write({actor,invoice,owner:t.reseller_id,parent:t.parent_id,plan:t.plan_id,kind:'refund',event:'refund:'+receiptId,
      gross:-amount_cents,base:-base,price:t.parent_rate_cents});
  }
  return {basis,onSale,preview,onChange,onRefund};
}
