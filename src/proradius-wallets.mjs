import {createHash} from 'node:crypto';
import {randomId} from './security.mjs';
import {WALLET_CREDIT_GUARD} from './reseller-credit.mjs';

// The source stores reseller funds as a DOUBLE. Round the dump's decimal
// representation once (ties away from zero), without binary floating point.
export function openingCents(value){
  if(typeof value!=='string'||value.length>80)return null;
  const parts=/^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/.exec(value);
  if(!parts)return null;
  const [,sign,whole,decimal='',exponent='0']=parts;
  const places=Number(exponent)-decimal.length+2;
  if(Math.abs(places)>128)return null;
  const coefficient=BigInt(whole+decimal),factor=10n**BigInt(Math.abs(places));
  const cents=places>=0?coefficient*factor:(coefficient+factor/2n)/factor;
  return cents>1000000000n?null:Number(sign==='-'?-cents:cents);
}

const schema=`
CREATE TABLE IF NOT EXISTS proradius_wallet_openings(
  owner_kind TEXT NOT NULL CHECK(owner_kind IN ('reseller','subscriber')),
  source_id TEXT NOT NULL, owner_id TEXT NOT NULL,
  account_id TEXT NOT NULL UNIQUE REFERENCES reference_wallet_accounts(id),
  entry_id TEXT NOT NULL UNIQUE REFERENCES reference_wallet_entries(id) DEFERRABLE INITIALLY DEFERRED,
  amount_cents INTEGER NOT NULL CHECK(amount_cents<>0 AND amount_cents BETWEEN -1000000000 AND 1000000000),
  operation_id TEXT NOT NULL, operator_id TEXT NOT NULL REFERENCES operators(id), created_at TEXT NOT NULL,
  CHECK(owner_kind='reseller' OR amount_cents>0),
  PRIMARY KEY(owner_kind,source_id), UNIQUE(owner_kind,owner_id)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS pro_opening_no_replace BEFORE INSERT ON proradius_wallet_openings
WHEN EXISTS(SELECT 1 FROM proradius_wallet_openings WHERE account_id=NEW.account_id OR entry_id=NEW.entry_id
  OR (owner_kind=NEW.owner_kind AND (source_id=NEW.source_id OR owner_id=NEW.owner_id)))
BEGIN SELECT RAISE(ABORT,'Opening evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS pro_opening_no_update BEFORE UPDATE ON proradius_wallet_openings BEGIN SELECT RAISE(ABORT,'Opening evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS pro_opening_no_delete BEFORE DELETE ON proradius_wallet_openings BEGIN SELECT RAISE(ABORT,'Opening evidence is immutable'); END;`;

// During a signed opening the only permissible ledger insert is the exact,
// reviewed first movement. This stricter guard lives only in the transaction.
const openingGuard=`
CREATE TRIGGER pro_opening_only BEFORE INSERT ON reference_wallet_entries
WHEN NOT EXISTS (
  SELECT 1 FROM proradius_wallet_openings p JOIN reference_wallet_accounts a ON a.id=p.account_id
  JOIN operators o ON o.id=p.operator_id AND (o.role='admin' OR (o.role='reseller' AND EXISTS (
        SELECT 1 FROM reference_reseller_profiles rp JOIN resellers r ON r.id=rp.reseller_id
        JOIN reference_resources g ON g.id=json_extract(rp.settings_json,'$.dashboard_group_id')
        JOIN json_each(g.payload_json,'$.permissions') perm
        WHERE rp.reseller_id=o.reseller_id AND rp.deleted_at IS NULL AND r.status='active'
        AND g.kind='permission_group' AND g.deleted_at IS NULL AND perm.value='manage_backup_import'
        AND NOT EXISTS (SELECT 1 FROM reference_operator_access ro WHERE ro.operator_id=o.id)))) AND o.status='active'
  WHERE a.owner_kind=p.owner_kind AND a.owner_id=p.owner_id AND a.currency='USD' AND a.revision=0
    AND p.entry_id=NEW.id AND p.account_id=NEW.account_id AND NEW.type='opening_balance'
    AND p.amount_cents=NEW.amount_cents AND p.amount_cents=NEW.balance_after_cents
    AND p.operation_id=NEW.operation_id AND p.operator_id=NEW.operator_id AND p.created_at=NEW.created_at
    AND NEW.invoice_id IS NULL AND NEW.transfer_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM reference_wallet_entries e WHERE e.account_id=a.id)
) BEGIN SELECT RAISE(ABORT,'Opening does not match the approved amount'); END;`;
const canonical=sql=>sql?.replace(/\s+/g,' ').trim().replace(/;$/,'');
const expected=canonical(WALLET_CREDIT_GUARD.replace(' IF NOT EXISTS',''));
function verifyGuard(db){
  const guard=db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='trigger' AND name='wallet_reseller_credit' AND tbl_name='reference_wallet_entries'").get();
  if(!db.isTransaction||canonical(guard?.sql)!==expected||!db.prepare('PRAGMA foreign_keys').get().foreign_keys||
     db.prepare('PRAGMA ignore_check_constraints').get().ignore_check_constraints)
    throw new Error('Wallet constraints could not be verified.');
}
function post(db,items,actor,now){
  if(!items.length)return;
  verifyGuard(db);
  const operation='opening:'+randomId();
  db.exec(schema);
  const create=db.prepare("INSERT INTO reference_wallet_accounts(id,owner_kind,owner_id,currency,revision,created_at) VALUES(?,?,?,'USD',0,?)");
  const record=db.prepare('INSERT INTO proradius_wallet_openings(owner_kind,source_id,owner_id,account_id,entry_id,amount_cents,operation_id,operator_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)');
  for(const {kind,ref,owner,account,amount} of items){
    const id=account??randomId();
    if(!account)create.run(id,kind,owner,now);
    record.run(kind,ref,owner,id,randomId(),amount,operation,actor,now);
  }
  // SQLite serializes this writer. If posting, verification or any later
  // import step fails, the caller rolls back the DDL and all ledger rows.
  const negative=items.some(item=>item.amount<0);
  db.exec(openingGuard);
  if(negative)db.exec('DROP TRIGGER main.wallet_reseller_credit');
  const posted=db.prepare(`INSERT INTO reference_wallet_entries(id,account_id,amount_cents,balance_after_cents,type,
    operation_id,transfer_id,invoice_id,note,operator_id,created_at)
    SELECT entry_id,account_id,amount_cents,amount_cents,'opening_balance',operation_id,NULL,NULL,
    'PROradius opening balance (USD)',operator_id,created_at FROM proradius_wallet_openings WHERE operation_id=?`).run(operation).changes;
  if(negative)db.exec(WALLET_CREDIT_GUARD);
  verifyGuard(db);
  db.exec('DROP TRIGGER main.pro_opening_only');
  const revised=db.prepare(`UPDATE reference_wallet_accounts SET revision=1 WHERE revision=0 AND id IN
    (SELECT account_id FROM proradius_wallet_openings WHERE operation_id=?)`).run(operation).changes;
  const verified=db.prepare(`SELECT count(*) n FROM proradius_wallet_openings p
    JOIN reference_wallet_entries e ON e.id=p.entry_id AND e.account_id=p.account_id
    JOIN reference_wallet_accounts a ON a.id=p.account_id AND a.revision=1
    WHERE p.operation_id=? AND e.amount_cents=p.amount_cents AND e.balance_after_cents=p.amount_cents
    AND e.type='opening_balance' AND e.operation_id=p.operation_id AND e.operator_id=p.operator_id
    AND (SELECT count(*) FROM reference_wallet_entries x WHERE x.account_id=a.id)=1`).get(operation).n;
  if([posted,revised,verified].some(n=>n!==items.length))throw new Error('Wallet posting count mismatch.');
}

const totals=total=>({total,add:0,existing:0,conflicts:0,ignored:0});
const priority={add:0,conflicts:1,existing:2,ignored:3};
const identifier=s=>typeof s==='string'&&/^[1-9]\d{0,19}$/.test(s)?s:'?';
function openingIndex(db){
  const keys=new Map();
  const add=row=>{
    for(const key of [row.owner_kind+':id:'+row.source_id,row.owner_kind+':owner:'+row.owner_id]){
      keys.set(key,keys.has(key)?false:row);
    }
  };
  const has=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  if(has.get('import_wallet_openings')){
    for(const row of db.prepare('SELECT owner_kind,source_id,owner_id,source_balance_cents amount_cents FROM import_wallet_openings').iterate())add(row);
  }
  if(has.get('proradius_wallet_openings')){
    for(const row of db.prepare('SELECT owner_kind,source_id,owner_id,amount_cents FROM proradius_wallet_openings').iterate())add(row);
  }
  return keys;
}

// Resolve only the identity links verified by importProfiles. Duplicate names,
// deleted owners and ambiguous matches never become financial destinations.
export function stageWallets(db,tables,profiles,sections){
  if(!sections.wallets&&!sections.subscriberWallets)return {digest:'',commit:()=>{}};
  const {summary}=profiles,prior=openingIndex(db),pending=[],samples=[[],[],[],[]];
  const currency=db.prepare('SELECT currency,revision FROM billing_settings WHERE id=1').get();
  const hash=createHash('sha256').update(JSON.stringify(currency));
  const accounts=db.prepare(`SELECT a.id,a.currency,a.revision,
    EXISTS(SELECT 1 FROM reference_wallet_entries e WHERE e.account_id=a.id) activity
    FROM reference_wallet_accounts a WHERE a.owner_kind=? AND a.owner_id=? ORDER BY a.id`);
  const money=summary.walletTotals={credit_cents:0,debt_cents:0};
  for(const [key,kind,rows] of [['wallets','reseller',tables.khreseller],['subscriberWallets','subscriber',tables.khclient]]){
    if(!sections[key])continue;
    const counts=summary[key]=totals(rows.length),reseller=kind==='reseller';
    for(const row of rows){
      const ref=identifier(reseller?row.id:row.user_id);
      const reserved=reseller&&ref==='1';
      const owner=reseller?profiles.resellers.get(ref):profiles.subscribers.get(row.username);
      const amount=reserved?null:openingCents(reseller?row.money:row.wallet);
      const username=!reserved&&owner?row.username:'';
      const report=(status,reason)=>{
        counts[status]++;
        hash.update(JSON.stringify([kind,ref,owner,amount,status,reason]));
        const sample=samples[priority[status]];
        if(sample.length<100)sample.push({kind,ref,username,amount_cents:amount,status,reason});
        if(status==='conflicts'&&summary.issues.length<200)summary.issues.push({section:key,ref,reason});
      };
      if(reserved){report('ignored','Reserved administrator.');continue;}
      if(amount===null||(!reseller&&amount<0)){
        report('conflicts','Missing or unsupported USD amount. Subscriber debt is excluded.');continue;
      }
      const byId=prior.get(kind+':id:'+ref),byOwner=prior.get(kind+':owner:'+owner);
      if(byId!==undefined||byOwner!==undefined){
        if(owner&&byId&&byId===byOwner&&byId.amount_cents===amount)report('existing','Opening already recorded.');
        else report('conflicts','Previous opening differs or belongs to another account.');
        continue;
      }
      if(!amount){report('ignored','Zero balance.');continue;}
      if(!owner||ref==='?'){report('conflicts','No verified account. Import the matching profile first or with the wallet.');continue;}
      if(currency.currency!=='USD'){report('conflicts','Nexus billing currency must be USD.');continue;}
      const wallets=accounts.all(kind,owner);
      hash.update(JSON.stringify(wallets));
      if(wallets.length>1||wallets.some(a=>a.revision!==0||a.currency!=='USD'||a.activity)){
        report('conflicts','Wallet already used or has a different currency.');continue;
      }
      pending.push({owner,kind,ref,account:wallets[0]?.id,amount});
      if(amount>0)money.credit_cents+=amount;
      else money.debt_cents-=amount;
      report('add',amount>0?'Opening credit.':'Opening debt.');
    }
  }
  summary.walletRows=samples.flat().slice(0,100);
  return {digest:hash.digest('hex'),commit:(actor,now)=>post(db,pending,actor,now)};
}
