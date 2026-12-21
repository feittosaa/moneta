import { createHash, randomInt } from 'node:crypto';
import {investmentCategory} from './public/movement.mjs';
import {cardPeriod, shift} from './public/card-periods.mjs';
import { initRuleCatalog, editCatalogRule, validPriority, catalogRules, importRuleCatalog, categoryKey, receiverDocument, condition, validateConditions, removeCatalogRule } from './category-rules.mjs';
const templates = [
  ['Moradia', 'Housing', 'Telecommunications', 'Utilities', 'Rent'], ['Alimentação', 'Food and drinks', 'Restaurants', 'Food delivery'],
  ['Mercado','Groceries','Supermarket','Supermarkets'], ['Impostos & Taxas','Tax on financial operations'],
  ['Transferências','Transfers','Transfer - PIX','Transfer - TED','Transfer between own accounts','Same person transfer'],
  ['Transporte','Taxi and ride-hailing', 'Transportation', 'Transport'], ['Saúde', 'Healthcare'],
  ['Educação', 'Education'], ['Lazer', 'Entertainment'], ['Compras', 'Shopping', 'Online shopping'],
  ['Salário', 'Salary'], ['Rendimentos', 'Interest', 'Proceeds interests and dividends'], ['Serviços', 'Services', 'Digital services'],
  ['Pagamento de fatura', 'Credit card payment'], ['Movimentação de investimentos', 'Investments','Fixed income','Mutual funds'],
];
const excluded = new Set(templates.slice(-2).map(([name]) => name));
const fold = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
// Condições marcadas com fromTransaction recebem o CPF ou CNPJ do destinatário da própria transação,
// que nunca sai do servidor.
function inheritDocument(db, id, nodes) {
  let document;
  const lookup = () => document ??= db.prepare(`SELECT json_extract(tx.value,'$.receiverDocument') AS doc
    FROM snapshots, json_each(snapshots.payload,'$.transactions') AS tx WHERE json_extract(tx.value,'$.id')=?`).get(id)?.doc
    || bad('Esta transação não tem o CPF ou CNPJ do destinatário.');
  const fill = group => Array.isArray(group) ? group.map(node => Array.isArray(node?.conditions) ? {...node,conditions:fill(node.conditions)}
    : node?.fromTransaction === true ? {field:'receiver_document',op:'equals',value:lookup()} : node) : group;
  return fill(nodes);
}
function bad(message) { throw Object.assign(new Error(message), { status: 400 }); }
function label(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100) bad('Informe um texto de até 100 caracteres.');
  return value.trim();
}
function cents(value) {
  if (value == null) return null;
  const n = Math.round(Number(value) * 100);
  if (!Number.isSafeInteger(n)) throw new Error('Valor monetário inválido.');
  return n;
}
function bankName(connector, accounts) {
  if (fold(connector) !== 'meupluggy') return connector;
  for (const account of accounts) {
    const name = account.name?.trim();
    if (!name) continue;
    const normalized = fold(name);
    if (/\bitau\b/.test(normalized)) return 'Itaú';
    if (/\bxp\b/.test(normalized)) return 'XP';
    if (/^(banco|bank|cooperativa) .+/.test(normalized)) return name;
  }
  return connector;
}

export function restoreBankNames(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = db.prepare(`SELECT c.id, c.institution, s.payload FROM connections c
      JOIN snapshots s ON s.item=c.id WHERE lower(c.institution)='meupluggy'`).all();
    for (const row of rows) {
      const snapshot = JSON.parse(row.payload);
      const institution = bankName(row.institution, snapshot.accounts);
      if (institution === row.institution) continue;
      for (const account of snapshot.accounts) account.institution = institution;
      db.prepare('UPDATE connections SET institution=? WHERE id=?').run(institution,row.id);
      db.prepare('UPDATE snapshots SET payload=? WHERE item=?').run(JSON.stringify(snapshot),row.id);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
const localDay = timestamp => new Date(timestamp).toLocaleDateString('en-CA',{timeZone:'America/Sao_Paulo'});
// Dia de uma data da Pluggy no horário de Brasília. Ela manda o instante em UTC: uma compra às 22h55
// do dia 24 chega como 01h55 do dia 25. Data sem hora, ou meia-noite UTC exata (só a data), vale como veio.
const pluggyDay = value => typeof value !== 'string' ? undefined :
  value.length <= 10 || /T00:00(?::00(?:\.0+)?)?Z$/.test(value) ? value.slice(0,10) : localDay(Date.parse(value));

// Vales (transporte, alimentação, bônus) não chegam pela Pluggy. Cada crédito vira, na mesma data,
// uma receita em Benefícios e uma despesa na categoria do vale.
export function voucherDates(voucher, until) {
  const last = voucher.end_date && voucher.end_date < until ? voucher.end_date : until;
  if (voucher.start_date > last) return [];
  if (voucher.frequency === 'once') return [voucher.start_date];
  const [year,month,day] = voucher.start_date.split('-').map(Number);
  const dates = [];
  for (let i = 0; ; i++) {
    let date;
    if (voucher.frequency === 'monthly') {
      // No mês sem o dia de início (31, 30, 29), o crédito cai no último dia.
      const length = new Date(Date.UTC(year,month+i,0)).getUTCDate();
      date = new Date(Date.UTC(year,month-1+i,Math.min(day,length)));
    } else date = new Date(Date.UTC(year,month-1,day+i*(voucher.frequency === 'weekly' ? 7 : 1)));
    const iso = date.toISOString().slice(0,10);
    if (iso > last) return dates;
    if (!(voucher.frequency === 'daily' && voucher.weekdays && [0,6].includes(date.getUTCDay()))) dates.push(iso);
  }
}
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  new Date(value+'T12:00:00Z').toISOString().slice(0,10) === value;
function voucherOccurrence(db, id) {
  const [, voucher, date] = /^voucher-(\d+)-(\d{4}-\d{2}-\d{2})-(?:in|out)$/.exec(id) || [];
  const row = voucher && db.prepare('SELECT * FROM vouchers WHERE id=?').get(Number(voucher));
  return Boolean(row && voucherDates(row,localDay(Date.now())).includes(date));
}

export function portfolioHistory(db) {
  const resolveCredit = creditHistory(db);
  return db.prepare('SELECT * FROM portfolio_history ORDER BY day,item').all()
    .map(({payload,...row}) => {
      const {accounts,holdings} = JSON.parse(payload);
      return {...row,accounts:resolveCredit(accounts,row.item,row.day),holdings};
    });
}

function creditHistory(db) {
  const previous = db.prepare('SELECT day,payload FROM portfolio_history WHERE item=? AND day<? ORDER BY day DESC');
  return (accounts,item,day) => accounts.map(account => {
    // No XP, a queda do saldo a zero com o vencimento antigo pode vir junto de um salto
    // no limite utilizado calculado. O último saldo corroborado é uma referência datada.
    if (account.type !== 'CREDIT' || account.institution !== 'XP' || account.usedFromLimit === false ||
        account.balance !== 0 || !(account.used > 0) || account.limit == null ||
        !account.due || account.due >= day || account.close) return account;
    for (const row of previous.iterate(item,day)) {
      const prior = JSON.parse(row.payload).accounts.find(a => a.id === account.id);
      if (!prior || prior.currency !== account.currency || prior.due !== account.due || prior.limit !== account.limit) break;
      if (prior.balance === 0 && prior.used === account.used) continue;
      if (prior.balance > 0 && prior.balance === prior.used && prior.used < account.used) {
        return {...account,used:prior.used,usedAsOf:row.day,reportedUsed:account.used};
      }
      break;
    }
    return account;
  });
}
// Metas: juntar dinheiro (save), com aportes e retiradas registrados à mão, ou limite de gasto mensal
// (limit) numa categoria ou no total, medido pela data da compra, como no Gasto mensal.
// Tabelas que surgiram depois da primeira versão. A Moneta Web cria estas antes de conferir o esquema
// de um cofre ou backup antigo; toda tabela nova entra aqui, não só em initFinance.
export function initNewTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS goals(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, currency TEXT NOT NULL,
      amount INTEGER NOT NULL, category INTEGER, deadline TEXT, created TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS goal_deposits(id TEXT PRIMARY KEY, goal INTEGER NOT NULL, date TEXT NOT NULL, amount INTEGER NOT NULL, description TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS rule_skips(rule INTEGER NOT NULL, tx TEXT NOT NULL, PRIMARY KEY(rule,tx));`);
}
export function initFinance(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS categories(id INTEGER PRIMARY KEY, name TEXT NOT NULL, key TEXT UNIQUE NOT NULL, custom INTEGER NOT NULL, internal INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS rules(id INTEGER PRIMARY KEY, term TEXT NOT NULL, category INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS wallet(id TEXT PRIMARY KEY,date TEXT NOT NULL,currency TEXT NOT NULL,amount INTEGER NOT NULL,kind TEXT NOT NULL,description TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS notes(tx TEXT PRIMARY KEY, note TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS assignments(tx TEXT PRIMARY KEY, category INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS preferences(name TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS portfolio_history(item TEXT NOT NULL, day TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(item,day));
    CREATE TABLE IF NOT EXISTS snapshots(item TEXT PRIMARY KEY, payload TEXT NOT NULL, updated TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS vouchers(id INTEGER PRIMARY KEY, name TEXT NOT NULL, currency TEXT NOT NULL, amount INTEGER NOT NULL,
      category INTEGER, frequency TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT, weekdays INTEGER NOT NULL DEFAULT 0);`);
  initNewTables(db);
  const seedHistory = db.prepare('INSERT OR IGNORE INTO portfolio_history VALUES (?,?,?)');
  for (const row of db.prepare('SELECT * FROM snapshots').all()) {
    const {accounts,holdings} = JSON.parse(row.payload);
    seedHistory.run(row.item,localDay(row.updated),JSON.stringify({accounts,holdings}));
  }
  if (!db.prepare('PRAGMA table_info(categories)').all().some(column => column.name === 'color')) {
    db.exec('ALTER TABLE categories ADD COLUMN color TEXT');
  }
  if (!db.prepare('PRAGMA table_info(categories)').all().some(c => c.name === 'deleted')) {
    db.exec('ALTER TABLE categories ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
  }
  if (!db.prepare('PRAGMA table_info(rules)').all().some(c => c.name === 'definition')) {
    db.exec('ALTER TABLE rules ADD COLUMN definition TEXT');
  }
  if (!db.prepare('PRAGMA table_info(rules)').all().some(c => c.name === 'priority')) {
    db.exec('ALTER TABLE rules ADD COLUMN priority INTEGER NOT NULL DEFAULT 5');
  }
  const seed = db.prepare('INSERT OR IGNORE INTO categories(name,key,custom,internal) VALUES (?,?,0,?)');
  for (const [name] of templates) seed.run(name, fold(name), Number(excluded.has(name)));
  initRuleCatalog(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const merged = db.prepare('SELECT * FROM categories WHERE key=?');
    for (const key of ['salario & renda','salario e renda','transferencias bancarias','transferencia interna']) {
      const old = merged.get(key);
      const target = merged.get(categoryKey(key));
      if (!old || !target) continue;
      for (const table of ['rules','assignments','rule_history']) {
        db.prepare('UPDATE '+table+' SET category=? WHERE category=?').run(target.id,old.id);
      }
      if (target.key === 'transferencias' && !target.custom) db.prepare('UPDATE categories SET internal=0 WHERE id=?').run(target.id);
      if (old.color) db.prepare('UPDATE categories SET color=COALESCE(color,?) WHERE id=?').run(old.color,target.id);
      db.prepare('DELETE FROM categories WHERE id=?').run(old.id);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
function accountKind(account, transactions) {
  if (account.type !== 'BANK') return null;
  if (account.institution === 'XP') {
    if (account.bankCode === '102') return 'Conta investimento';
    if (account.bankCode === '348') return 'Conta corrente';
    // Older snapshots only retain the counterparty description on internal transfers.
    const evidence = new Set();
    for (const tx of transactions) {
      if (tx.account !== account.id) continue;
      const match = /^transferencia (recebida da|enviada para a) conta (digital|investimento)$/.exec(fold(tx.description));
      if (!match || !tx.amount || (match[1] === 'recebida da') !== (tx.amount > 0)) continue;
      evidence.add(match[2] === 'digital' ? 'Conta investimento' : 'Conta corrente');
    }
    if (evidence.size === 1) return [...evidence][0];
    if (account.subtype === 'CHECKING_ACCOUNT') return null;
  }
  return {CHECKING_ACCOUNT:'Conta corrente',SAVINGS_ACCOUNT:'Conta poupança',INVESTMENT_ACCOUNT:'Conta investimento'}[account.subtype] || null;
}

const categoryPalette = ['#78A9FF','#FF896B','#64C6AE','#C69AF5','#FFD147','#75C9E6','#E897B5','#A8CA75'];

const categoryColors = new Map(Object.entries({
  'saude':'#69CA92', 'pet':'#A3D47C', 'pets':'#A3D47C', 'pet shop':'#A3D47C', 'animais de estimacao':'#A3D47C', 'salario':'#F77F71',
  'transferencias':'#8EAABD', 'mercado':'#C3D46B', 'alimentacao':'#F3A46D',
  'transporte':'#75B9EF', 'moradia':'#AA9DEB', 'investimentos':'#69C8AE',
  'educacao':'#79AFDE', 'pagamento de fatura':'#FFE699'
}));

function validColor(color) {
  if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) bad('Escolha uma cor válida.');
  return color.toUpperCase();
}

export function overview(db, {frozen = true} = {}) {
  const categories = db.prepare('SELECT * FROM categories WHERE deleted=0 ORDER BY name').all()
    .map(c => ({...c,color:c.color ?? categoryColors.get(c.key) ?? categoryPalette[(c.id-1) % categoryPalette.length]}));
  const rules = db.prepare('SELECT * FROM rules ORDER BY priority, id').all()
    .map(({definition,...rule}) => ({...rule,...(definition ? JSON.parse(definition) : {})}));
  const inherited = catalogRules(db, categories);
  const notes = new Map(db.prepare('SELECT * FROM notes').all().map(r => [r.tx,r.note]));
  const history = new Map(frozen ? db.prepare('SELECT tx,category FROM rule_history').all().map(row => [row.tx,row.category]) : []);
  // Lançamentos que já existiam quando a regra foi criada e que ela não alcança, até a pessoa aplicá-la ao histórico.
  const skips = new Set(frozen ? db.prepare('SELECT rule,tx FROM rule_skips').all().map(row => row.rule+' '+row.tx) : []);
  const internalCategories = new Set(categories.filter(c => c.internal).map(c => c.id));
  const normalizedRules = rules.map(rule => ({...rule,matches:rule.conditions ? condition({op:rule.mode,conditions:rule.conditions}) : tx => fold(tx.description).includes(fold(rule.term))}));
  const manual = new Map(db.prepare('SELECT * FROM assignments').all().map(x => [x.tx, x.category]));
  const aliases = new Map();
  for (const [name,...others] of templates) {
    const id = categories.find(x => x.key === fold(name))?.id;
    for (const alias of [name,...others]) aliases.set(fold(alias),id);
  }
  const accounts = [], holdings = [], transactions = [], bills = [];
  function append(data) {
    accounts.push(...data.accounts.map(a => ({...a,kind:accountKind(a,data.transactions)})));
    holdings.push(...data.holdings);
    bills.push(...(data.bills || []));
    const creditAccounts = new Set(data.accounts.filter(a => a.type === 'CREDIT').map(a => a.id));
    for (const tx of data.transactions) {
      const description = fold(tx.description);
      const rule = normalizedRules.find(r => r.active !== false && !skips.has(r.id+' '+tx.id) && r.matches?.(tx));
      const automatic = history.has(tx.id) ? history.get(tx.id) : inherited.find(r => r.matches?.(tx))?.category;
      const cardPayment = creditAccounts.has(tx.account) && tx.amount > 0 && /^(?:pagamento\b|pagamentos validos normais$)/.test(description);
      const movement = cardPayment ? 'Pagamento de fatura' : investmentCategory(tx);
      const classified = automatic ?? aliases.get(fold(tx.providerCategory));
      const internal = internalCategories.has(classified);
      const fallback = movement ? aliases.get(categoryKey(movement)) : null;
      const category = manual.get(tx.id) ?? rule?.category ?? (internal && movement ? fallback : automatic) ?? fallback ?? classified ?? null;
      const displayTx = {...tx};
      // O número fica no servidor; a página só sabe se há CPF ou CNPJ, para oferecer a regra por ele.
      if (tx.receiverDocument) displayTx.receiverKind = tx.receiverDocument.length === 11 ? 'CPF' : 'CNPJ';
      delete displayTx.receiverDocument;
      transactions.push({...displayTx, note:notes.get(tx.id) || '', category, manual:manual.has(tx.id)});
    }
  }
  const resolveCredit = creditHistory(db);
  const sources = db.prepare('SELECT * FROM snapshots ORDER BY item').all().map(row => {
    const snapshot = JSON.parse(row.payload);
    snapshot.accounts = resolveCredit(snapshot.accounts,row.item,localDay(row.updated));
    append(snapshot);
    return {item:row.item, updated:row.updated,needsCardSync:!Array.isArray(snapshot.bills) && snapshot.accounts.some(a => a.type === 'CREDIT')};
  });
  const balances = new Map();
  const cash = db.prepare('SELECT * FROM wallet').all().map(row => {
    balances.set(row.currency,(balances.get(row.currency) || 0)+row.amount);
    return {...row,account:'wallet-'+row.currency,pending:false,providerCategory:row.kind === 'adjustment' ? 'Transfer between own accounts' : ''};
  });
  append({holdings:[],transactions:cash,accounts:[...balances].map(([currency,balance]) =>
    ({id:'wallet-'+currency,type:'CASH',name:'Carteira',currency,balance,auto:0}))});
  const benefits = categories.find(c => c.key === 'beneficios')?.id ?? null;
  const today = localDay(Date.now());
  const vouchers = db.prepare('SELECT * FROM vouchers ORDER BY name,id').all();
  for (const voucher of vouchers) {
    const account = 'voucher-'+voucher.id;
    accounts.push({id:account,type:'VOUCHER',institution:'Vale',name:voucher.name,kind:voucher.name,currency:voucher.currency,balance:0,auto:0});
    for (const date of voucherDates(voucher,today)) {
      for (const [side,amount,category] of [['in',voucher.amount,benefits],['out',-voucher.amount,voucher.category]]) {
        const id = account+'-'+date+'-'+side;
        transactions.push({id,date,description:voucher.name,amount,currency:voucher.currency,account,pending:false,providerCategory:'',
          voucher:voucher.id,note:notes.get(id) || '',category:manual.get(id) ?? category,manual:manual.has(id)});
      }
    }
  }
  transactions.sort((a,b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
  const deposits = new Map();
  for (const deposit of db.prepare('SELECT * FROM goal_deposits ORDER BY date DESC,id').all()) {
    if (!deposits.has(deposit.goal)) deposits.set(deposit.goal,[]);
    deposits.get(deposit.goal).push(deposit);
  }
  const goals = db.prepare('SELECT * FROM goals ORDER BY kind,name,id').all().map(goal => {
    const list = deposits.get(goal.id) || [];
    return {...goal,deposits:list,saved:list.reduce((sum,d) => sum+d.amount,0)};
  });
  const currency = db.prepare("SELECT value FROM preferences WHERE name='currency'").get()?.value || 'BRL';
  return {currency,bills,categories,rules,vouchers,goals,catalogRules:inherited.map(({matches,...rule}) => rule),accounts,holdings,transactions,sources};
}
function categoryChanges(before, after) {
  const next = new Map(after.map(tx => [tx.id, tx.category]));
  return before.filter(tx => tx.category !== (next.get(tx.id) ?? null)).map(tx => ({
    id:tx.id, date:tx.date, description:tx.description, account:tx.account, amount:tx.amount, currency:tx.currency,
    from:tx.category, to:next.get(tx.id) ?? null}));
}
// Lançamentos cuja categoria muda quando as regras passam a valer para todo o histórico.
export function ruleChanges(db) {
  const { transactions } = overview(db);
  const changes = categoryChanges(transactions, overview(db, {frozen:false}).transactions);
  const token = createHash('sha256').update(JSON.stringify(changes.map(c => [c.id, c.from, c.to]))).digest('hex');
  return { total: transactions.length, changes, token };
}
export function editFinance(db, path, body) {
  if (path === '/api/wallet') {
    if (!/^wallet-[0-9a-f-]{36}$/.test(body.id) || !Intl.supportedValuesOf('currency').includes(body.currency) ||
        !Number.isSafeInteger(body.amount) || !body.amount || !['adjustment','income','expense'].includes(body.kind) ||
        (body.kind === 'income' && body.amount < 0) || (body.kind === 'expense' && body.amount > 0)) bad('Movimentação inválida.');
    const date = new Date(body.date+'T12:00:00Z');
    if (!Number.isFinite(+date) || date.toISOString().slice(0,10) !== body.date) bad('Data inválida.');
    const description = label(body.description);
    const previous = db.prepare('SELECT * FROM wallet WHERE id=?').get(body.id);
    if (previous) {
      if (['date','currency','amount','kind'].some(k => body[k] !== previous[k]) || description !== previous.description) bad('Movimentação já registrada.');
      return;
    }
    db.prepare('INSERT INTO wallet VALUES(?,?,?,?,?,?)').run(body.id,body.date,body.currency,body.amount,body.kind,description);
    return;
  }
  if (path === '/api/vouchers') {
    const voucher = {name:label(body.name),amount:body.amount,currency:body.currency,category:body.category,frequency:body.frequency,
      start_date:body.start,end_date:body.end ?? null,weekdays:Number(body.frequency === 'daily' && body.weekdays === true)};
    if (!Number.isSafeInteger(voucher.amount) || voucher.amount <= 0) bad('Informe um valor maior que zero.');
    if (!Intl.supportedValuesOf('currency').includes(voucher.currency)) bad('Moeda inválida.');
    if (!Number.isInteger(voucher.category) || !db.prepare('SELECT 1 FROM categories WHERE id=? AND deleted=0').get(voucher.category)) bad('Selecione uma categoria.');
    if (!['once','daily','weekly','monthly'].includes(voucher.frequency)) bad('Recorrência inválida.');
    if (!validDate(voucher.start_date)) bad('Data inválida.');
    if (voucher.frequency === 'once') voucher.end_date = null;
    if (voucher.end_date != null && (!validDate(voucher.end_date) || voucher.end_date < voucher.start_date)) bad('A data final deve ser igual ou posterior ao início.');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare("INSERT OR IGNORE INTO categories(name,key,custom,internal) VALUES ('Benefícios','beneficios',0,0)").run();
      const fields = Object.keys(voucher);
      if (body.id == null) db.prepare('INSERT INTO vouchers(id,'+fields+') VALUES (?,'+fields.map(() => '?')+')').run(randomInt(1,2**47),...Object.values(voucher));
      else if (!Number.isSafeInteger(body.id) || !db.prepare('UPDATE vouchers SET '+fields.map(f => f+'=?')+' WHERE id=?').run(...Object.values(voucher),body.id).changes) bad('Vale desconhecido.');
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return;
  }
  if (path === '/api/vouchers/remove') {
    if (!Number.isSafeInteger(body.id)) bad('Vale desconhecido.');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM vouchers WHERE id=?').run(body.id);
      for (const table of ['assignments','notes']) db.prepare('DELETE FROM '+table+" WHERE tx GLOB ?").run('voucher-'+body.id+'-*');
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return;
  }
  if (path === '/api/goals') {
    const previous = body.id == null ? null : db.prepare('SELECT * FROM goals WHERE id=?').get(body.id);
    if (body.id != null && (!Number.isSafeInteger(body.id) || !previous)) bad('Meta desconhecida.');
    const kind = previous?.kind ?? body.kind;
    if (!['save','limit'].includes(kind)) bad('Tipo de meta inválido.');
    const goal = {kind,name:label(body.name),currency:previous?.currency ?? body.currency,amount:body.amount,
      category:kind === 'limit' ? body.category ?? null : null,deadline:kind === 'save' ? body.deadline || null : null};
    if (!Number.isSafeInteger(goal.amount) || goal.amount <= 0) bad('Informe um valor maior que zero.');
    if (!Intl.supportedValuesOf('currency').includes(goal.currency)) bad('Moeda inválida.');
    if (goal.deadline != null && !validDate(goal.deadline)) bad('Data inválida.');
    if (goal.category != null && (!Number.isInteger(goal.category) ||
        !db.prepare('SELECT 1 FROM categories WHERE id=? AND deleted=0 AND internal=0').get(goal.category))) bad('Selecione uma categoria.');
    // Um limite por categoria (ou para o total) em cada moeda: dois limites para o mesmo gasto se contradizem.
    if (kind === 'limit' && db.prepare('SELECT 1 FROM goals WHERE kind=? AND currency=? AND category IS ? AND id IS NOT ?')
        .get('limit',goal.currency,goal.category,body.id ?? null)) bad(goal.category == null ? 'Já existe um limite para o total de despesas.' : 'Já existe um limite para essa categoria.');
    const fields = Object.keys(goal);
    if (previous) db.prepare('UPDATE goals SET '+fields.map(f => f+'=?')+' WHERE id=?').run(...Object.values(goal),body.id);
    else db.prepare('INSERT INTO goals(id,created,'+fields+') VALUES (?,?,'+fields.map(() => '?')+')')
      .run(randomInt(1,2**47),localDay(Date.now()),...Object.values(goal));
    return;
  }
  if (path === '/api/goals/remove') {
    if (!Number.isSafeInteger(body.id)) bad('Meta desconhecida.');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM goals WHERE id=?').run(body.id);
      db.prepare('DELETE FROM goal_deposits WHERE goal=?').run(body.id);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return;
  }
  if (path === '/api/goals/deposit') {
    // O id vem da página, como na carteira: reenviar o mesmo aporte não o registra duas vezes.
    if (typeof body.id !== 'string' || !/^goal-[0-9a-f-]{36}$/.test(body.id)) bad('Aporte inválido.');
    const goal = Number.isSafeInteger(body.goal) && db.prepare("SELECT * FROM goals WHERE id=? AND kind='save'").get(body.goal);
    if (!goal) bad('Meta desconhecida.');
    if (!Number.isSafeInteger(body.amount) || !body.amount) bad('Informe um valor diferente de zero.');
    if (!validDate(body.date)) bad('Data inválida.');
    const description = typeof body.description === 'string' && body.description.trim() ? label(body.description) : body.amount > 0 ? 'Aporte' : 'Retirada';
    const previous = db.prepare('SELECT * FROM goal_deposits WHERE id=?').get(body.id);
    if (previous) {
      if (previous.goal !== goal.id || previous.amount !== body.amount || previous.date !== body.date) bad('Aporte já registrado.');
      return;
    }
    const saved = db.prepare('SELECT coalesce(sum(amount),0) AS total FROM goal_deposits WHERE goal=?').get(goal.id).total;
    if (saved+body.amount < 0) bad('A retirada é maior que o valor guardado na meta.');
    db.prepare('INSERT INTO goal_deposits VALUES (?,?,?,?,?)').run(body.id,goal.id,body.date,body.amount,description);
    return;
  }
  if (path === '/api/goals/deposit/remove') {
    if (typeof body.id !== 'string' || !db.prepare('DELETE FROM goal_deposits WHERE id=?').run(body.id).changes) bad('Aporte desconhecido.');
    return;
  }
  if (path === '/api/transaction') {
    if (typeof body.note !== 'string' || body.note.length > 2000) bad('A nota deve ter até 2.000 caracteres.');
    db.exec('BEGIN IMMEDIATE');
    try {
      editFinance(db,'/api/assignment',body);
      if (body.note.trim()) db.prepare('INSERT OR REPLACE INTO notes VALUES (?,?)').run(body.id,body.note.trim());
      else db.prepare('DELETE FROM notes WHERE tx=?').run(body.id);
      let created;
      if (body.ruleTerm != null) created = editFinance(db,'/api/rules',{term:body.ruleTerm,category:body.category});
      if (body.rule != null) created = editFinance(db,'/api/rules',{name:body.rule.name,mode:body.rule.mode,active:true,priority:body.rule.priority,
        conditions:inheritDocument(db,body.id,body.rule.conditions),category:body.category});
      db.exec('COMMIT');
      return created;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  if (path === '/api/settings/currency') {
    if (!Intl.supportedValuesOf('currency').includes(body.currency)) bad('Moeda inválida.');
    db.prepare("INSERT OR REPLACE INTO preferences VALUES ('currency',?)").run(body.currency);
    return;
  }
  if (path === '/api/rules/apply') {
    if (body.confirmed !== true) bad('Confirme a aplicação das regras.');
    db.exec('BEGIN IMMEDIATE');
    try {
      const { total, changes, token } = ruleChanges(db);
      // A prévia aprovada precisa ser exatamente o que será aplicado.
      if (body.token != null && body.token !== token)
        throw Object.assign(new Error('As alterações mudaram desde a prévia. Abra a revisão de novo.'), {status:409});
      // Remove classificações congeladas por importações limitadas a lançamentos novos.
      db.exec('DELETE FROM rule_history; DELETE FROM rule_skips');
      db.exec('COMMIT');
      return { total, changed: changes.length };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  if (path === '/api/rules/history') {
    // Leva a regra recém-criada aos lançamentos que já existiam, os mesmos mostrados na criação.
    if (!Number.isSafeInteger(body.id) || !db.prepare('SELECT 1 FROM rules WHERE id=?').get(body.id)) bad('Regra desconhecida.');
    return { changed: db.prepare('DELETE FROM rule_skips WHERE rule=?').run(body.id).changes };
  }
  if (path === '/api/rules/import') return importRuleCatalog(db, body);
  const category = body.category;
  if (category != null && (!Number.isInteger(category) || !db.prepare('SELECT 1 FROM categories WHERE id=? AND deleted=0').get(category))) bad('Categoria inválida.');
  if (path === '/api/rules' || path === '/api/rules/edit') {
    if (body.key != null) return editCatalogRule(db,body);
    if (!category) bad('Selecione uma categoria.');
    // Entre as suas regras, a de prioridade 1 é testada primeiro; empates seguem a ordem de criação.
    const priority = body.priority ?? 5;
    if (!validPriority(priority)) bad('A prioridade vai de 1 a 10.');
    const advanced = body.conditions != null;
    const name = label(advanced ? body.name : body.term);
    const definition = advanced ? JSON.stringify({name,mode:body.mode,active:body.active !== false,
      conditions:validateConditions(body.conditions,body.mode)}) : null;
    if (path === '/api/rules/edit') {
      if (!Number.isSafeInteger(body.id) || !db.prepare('UPDATE rules SET term=?,category=?,definition=?,priority=? WHERE id=?').run(name,category,definition,priority,body.id).changes) bad('Regra desconhecida.');
    } else {
      // Desempates usam a ordem de criação. Reserva bits para criações offline nos dois aparelhos.
      const last = db.prepare('SELECT max(id) AS id FROM rules').get().id || 0;
      const id = Math.max(last+1,Date.now()*2048+randomInt(2048));
      // A regra nova vale para os lançamentos que chegarem. Os já existentes que ela mudaria ficam de fora
      // e voltam como prévia, para a pessoa decidir se aplica a eles também.
      const before = overview(db).transactions;
      db.prepare('INSERT INTO rules(id,term,category,definition,priority) VALUES(?,?,?,?,?)').run(id,name,category,definition,priority);
      const changes = categoryChanges(before, overview(db).transactions);
      const skip = db.prepare('INSERT OR IGNORE INTO rule_skips VALUES (?,?)');
      for (const change of changes) skip.run(id,change.id);
      return { id, changes };
    }
    return;
  }
  if (path === '/api/categories/edit') {
    const name = label(body.name);
    const existing = db.prepare('SELECT id FROM categories WHERE deleted=0 AND lower(name)=lower(?) AND id<>?').get(name,body.id);
    if (existing) bad('Essa categoria já existe.');
    if (!db.prepare('UPDATE categories SET name=?, color=?, internal=? WHERE id=? AND deleted=0').run(name,validColor(body.color),Number(body.internal === true),body.id).changes) bad('Categoria inválida.');
    return;
  }
  if (path === '/api/categories/remove') {
    if (!Number.isSafeInteger(body.id)) bad('Categoria inválida.');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE categories SET deleted=1 WHERE id=?').run(body.id);
      for (const table of ['rules','assignments','rule_history']) db.prepare('DELETE FROM '+table+' WHERE category=?').run(body.id);
      db.exec('DELETE FROM rule_skips WHERE rule NOT IN (SELECT id FROM rules)');
      db.prepare('UPDATE vouchers SET category=NULL WHERE category=?').run(body.id);
      // Sem a categoria, o limite viraria limite do total: ele sai junto.
      db.prepare("DELETE FROM goals WHERE kind='limit' AND category=?").run(body.id);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return;
  }
  if (path === '/api/categories/color') {
    const color = validColor(body.color);
    if (!Number.isSafeInteger(body.id) || !db.prepare('UPDATE categories SET color=? WHERE id=?').run(color,body.id).changes) bad('Categoria inválida.');
    return;
  }
  if (path === '/api/categories') {
    const name = label(body.name);
    const key = categoryKey(name);
    const existing = db.prepare('SELECT id FROM categories WHERE deleted=0 AND (key=? OR lower(name)=lower(?))').get(key,name);
    if (existing) bad('Essa categoria já existe.');
    db.prepare(`INSERT INTO categories(name,key,custom,internal,color) VALUES(?,?,1,?,?)
      ON CONFLICT(key) DO UPDATE SET name=excluded.name,internal=excluded.internal,color=excluded.color,deleted=0`)
      .run(name,key,Number(body.internal === true),body.color == null ? null : validColor(body.color));
  } else if (path === '/api/rules/remove') {
    if (body.key != null) return removeCatalogRule(db,body.key);
    if (!Number.isInteger(body.id)) bad('Regra inválida.');
    db.prepare('DELETE FROM rules WHERE id=?').run(body.id);
    db.prepare('DELETE FROM rule_skips WHERE rule=?').run(body.id);
  } else {
    const id = label(body.id);
    const exists = db.prepare(`
      SELECT 1 FROM snapshots, json_each(snapshots.payload, '$.transactions') AS tx
      WHERE json_extract(tx.value, '$.id') = ? UNION ALL SELECT 1 FROM wallet WHERE id=? LIMIT 1
    `).get(id,id);
    if (!exists && !voucherOccurrence(db,id)) bad('Transação desconhecida.');
    if (category == null) db.prepare('DELETE FROM assignments WHERE tx=?').run(id);
    else db.prepare('INSERT OR REPLACE INTO assignments VALUES(?,?)').run(id,category);
  }
}
// Listagens da Pluggy (docs.pluggy.ai). As listas comuns paginam por page/totalPages.
// /v2/transactions pagina por cursor: `next` já é a query da próxima página, pronta para
// anexar ao endpoint, e vem nulo na última.
async function collect(get, endpoint, params, cursor = false) {
  const rows = [];
  const page = data => {
    if (!Array.isArray(data.results)) throw new Error('Página inválida.');
    rows.push(...data.results);
  };
  if (!cursor) {
    for (let number = 1, total = 1; number <= total; number++) {
      const data = await get(endpoint + '?' + new URLSearchParams({...params, page:number}));
      page(data);
      total = Number(data.totalPages) || 1;
    }
    return rows;
  }
  const requested = new Set();
  for (let query = '?' + new URLSearchParams(params); query; ) {
    if (!query.startsWith('?') || requested.has(query)) throw new Error('Cursor de paginação inválido.');
    requested.add(query);
    const data = await get(endpoint + query);
    page(data);
    query = data.next || '';
    if (typeof query !== 'string') throw new Error('Cursor de paginação inválido.');
  }
  return rows;
}

// O número de transferência documentado é <COMPE>/<agência>/<conta>. Como a agência tem
// quatro dígitos, um primeiro segmento de três dígitos identifica o banco.
function bankCode(transferNumber) {
  const [first, ...rest] = String(transferNumber ?? '').split('/');
  return rest.length && /^\d{3}$/.test(first) ? first : undefined;
}

// Limite total do contrato do cartão, preferindo a visão consolidada quando a instituição
// também informa linhas individuais.
function totalCreditLine(credit) {
  const lines = (credit.disaggregatedCreditLimits || []).filter(l => l.creditLineLimitType === 'LIMITE_CREDITO_TOTAL');
  return lines.find(l => /^CONSOLIDA/i.test(l.consolidationType ?? ''));
}

function accountRecord(itemId, institution, a) {
  const credit = a.creditData || {};
  const line = totalCreditLine(credit);
  const balance = cents(a.balance);
  const limit = cents(credit.creditLimit ?? line?.customizedLimitAmount ?? line?.limitAmount);
  const reportedUsed = cents(line?.usedAmount);
  const used = reportedUsed ??
    (credit.creditLimit != null && credit.availableCreditLimit != null ? cents(credit.creditLimit)-cents(credit.availableCreditLimit) : null);
  return {id:a.id, institution, name:a.name || a.subtype, last4:String(a.number || '').slice(-4),
    bankCode:bankCode(a.bankData?.transferNumber), subtype:a.subtype,
    close:credit.balanceCloseDate?.slice(0,10), due:credit.balanceDueDate?.slice(0,10),
    openAmount:a.type === 'CREDIT' && credit.balanceCloseDate && credit.balanceDueDate ? balance : null,
    used, usedFromLimit:a.type === 'CREDIT' && used != null ? reportedUsed == null : undefined,
    type:a.type, currency:a.currencyCode, balance, limit,
    // Cartões do mesmo contrato na mesma conexão informam o mesmo limite e o mesmo saldo.
    // O patrimônio conta essa dívida uma vez só.
    shared:a.type === 'CREDIT' && limit != null && (balance || used) ? JSON.stringify([itemId,a.currencyCode,limit,balance,used]) : undefined,
    // Valor aplicado automaticamente, como a instituição o informa (nulo quando ela não informa).
    auto:cents(a.bankData?.automaticallyInvestedBalance) || 0};
}
const held = h => Boolean(h) && (h.net || h.gross);
// Por quantos dias uma posição que a Pluggy deixou de informar, sem rastro de resgate, continua
// com o último saldo conhecido. Depois disso, sai do patrimônio.
const staleDays = 15;
// Posições registradas no histórico dos últimos dias, a mais recente de cada uma.
function recentHoldings(db,item) {
  const since = localDay(Date.now()-staleDays*86400000);
  const found = new Map();
  for (const row of db.prepare('SELECT payload FROM portfolio_history WHERE item=? AND day>=? ORDER BY day').all(item,since)) {
    for (const h of JSON.parse(row.payload).holdings || []) found.set(h.id,h);
  }
  return found.values();
}
// Rastro de que a posição saiu de fato: venceu, tem venda no extrato do investimento ou entrou
// dinheiro de investimento nas contas da conexão desde a última vez em que ela apareceu.
async function redeemed(get,holding,due,transactions) {
  const today = localDay(Date.now());
  if (due && due.slice(0,10) <= today) return true;
  const since = localDay(Date.parse(holding.lastSeen || 0)-3*86400000);
  try {
    const moves = await collect(get,`/investments/${encodeURIComponent(holding.id)}/transactions`,{});
    if (moves.some(m => m.type === 'SELL' && m.date?.slice(0,10) >= since)) return true;
  } catch {}
  const credited = [...transactions.values()]
    .filter(t => t.amount > 0 && t.date >= since && t.currency === holding.currency && investmentCategory(t) === 'Movimentação de investimentos')
    .reduce((sum,t) => sum+t.amount,0);
  return credited >= Math.abs(holding.net || holding.gross)*0.9;
}
// Valor que a instituição já soma no saldo do cartão, mas ainda não listou como lançamento. Na XP,
// a compra parcelada só aparece quando a primeira parcela é lançada, enquanto a compra à vista
// aparece pendente na hora. É o saldo menos a fatura em aberto e as parcelas futuras. Só é calculado
// quando a fatura em aberto é estimada pelas compras: com fatura fechada ainda por vencer, ou com o
// valor da fatura aberta informado pela instituição, o saldo não fecha com as compras.
const unlistedMinimum = 500;
function unlistedAmount(card, data, today) {
  if (card.type !== 'CREDIT' || !(card.balance > 0) ||
      data.accounts.some(other => other !== card && other.shared && other.shared === card.shared) ||
      data.bills.some(b => b.account === card.id && b.currency === card.currency && b.due >= today)) return 0;
  const current = cardPeriod(data,card,today.slice(0,7),today);
  const month = current.openMonth;
  const open = month && cardPeriod(data,card,month,today);
  if (!open?.open || !open.estimated) return 0;
  let listed = 0;
  // Parcelas futuras: cinco anos cobrem qualquer parcelamento.
  for (let n = 0; n < 60; n++) listed += cardPeriod(data,card,shift(month+'-01',n).slice(0,7),today).remaining || 0;
  const gap = card.balance - listed;
  return gap >= unlistedMinimum ? gap : 0;
}
// Na XP, a parcela 1 de uma compra parcelada chega pendente sem o número da parcela (ele só vem quando
// a fatura fecha), enquanto o saldo já soma a compra inteira desde antes. Se depois que o valor não
// detalhado apareceu surge uma compra pendente de que ele é k vezes o valor, ela é a parcela 1 de k+1
// e o valor são as parcelas seguintes. A parcela 1 carrega a sobra do arredondamento: menos de um
// centavo por parcela acima das outras. Compras que já estavam listadas quando o valor apareceu
// (`known`) não contam: uma compra à vista de R$ 100 não explica R$ 400 de outra.
const loose = (card, t) => t.account === card.id && t.currency === card.currency && t.pending && !t.billId &&
  t.installments == null && t.amount < 0;
function inferInstallments(card, data, today, known) {
  const gap = unlistedAmount(card,data,today);
  if (!gap) return;
  const matches = [];
  for (const t of data.transactions) {
    if (!loose(card,t) || known.has(t.id) || t.date > today) continue;
    const k = Math.round(gap/-t.amount);
    if (k >= 1 && k <= 23 && Math.abs(gap+k*t.amount) <= k*(k+1)) matches.push({t,k});
  }
  // Mais de uma compra possível: não dá para saber qual é. A mesma compra repetida pela Pluggy
  // (cardRows) conta uma vez só.
  if (new Set(matches.map(({t,k}) => [t.date,t.amount,k].join())).size !== 1) return;
  for (const {t,k} of matches) Object.assign(t,{installment:1,installments:k+1,purchaseDate:t.date,laterAmount:-Math.round(gap/k),inferred:true});
}
export async function synchronize(db, get) {
  const records = [];
  for (const item of db.prepare('SELECT * FROM connections').all()) {
    const accounts = [], bills = new Map(), transactions = new Map();
    const sourceAccounts = await collect(get,'/accounts',{itemId:item.id});
    const institution = bankName(item.institution, sourceAccounts);
    for (const a of sourceAccounts) {
      accounts.push(accountRecord(item.id,institution,a));
      if (a.type === 'CREDIT') {
        for (const b of await collect(get,'/bills',{accountId:a.id})) {
          if (!b.id || !b.dueDate || b.totalAmount == null) throw new Error('Fatura incompleta.');
          bills.set(b.id,{id:b.id,account:a.id,close:b.billClosingDate?.slice(0,10),due:b.dueDate.slice(0,10),amount:cents(b.totalAmount),
            currency:b.totalAmountCurrencyCode || a.currencyCode, payments:(b.payments || []).map(p => ({
              date:p.paymentDate?.slice(0,10), amount:cents(p.amount),currency:p.currencyCode || b.totalAmountCurrencyCode
            }))});
        }
      }
      for (const t of await collect(get,'/v2/transactions',{accountId:a.id},true)) {
        const currency = t.amountInAccountCurrency != null ? a.currencyCode : t.currencyCode || a.currencyCode;
        const amount = cents(t.amountInAccountCurrency ?? t.amount);
        if (!t.id || amount == null || !t.date) throw new Error('Transação incompleta.');
        const debit = t.type ? t.type === 'DEBIT' : (a.type === 'CREDIT' ? amount > 0 : amount < 0);
        const forecast = t.creditCardMetadata?.billForecastDate;
        transactions.set(t.id,{id:t.id, account:a.id, date:pluggyDay(t.date), description:t.description || t.descriptionRaw || 'Sem descrição',
          receiverDocument:receiverDocument(t.paymentData?.receiver?.documentNumber?.value), operation:t.operationType,installment:t.creditCardMetadata?.installmentNumber,installments:t.creditCardMetadata?.totalInstallments,
          // A XP manda "0001-01" quando ainda não sabe a fatura; sem previsão, a compra vai pelo ciclo.
          forecast:/^(?:19|20)\d\d-(?:0[1-9]|1[0-2])/.test(forecast ?? '') ? forecast : undefined, billPostDate:t.creditCardMetadata?.billPostDate?.slice(0,10),
          purchaseDate:pluggyDay(t.creditCardMetadata?.purchaseDate),billId:t.creditCardMetadata?.billId || null,
          providerCategory:t.operationType === 'PAGAMENTO_FATURA' ? 'Pagamento de fatura' : t.category || '', pending:t.status === 'PENDING', currency, amount:Math.abs(amount)*(debit?-1:1)});
      }
    }
    // Keep previously imported closed statements when the provider's history window shrinks.
    const saved = db.prepare('SELECT payload FROM snapshots WHERE item=?').get(item.id);
    const prior = saved ? JSON.parse(saved.payload) : null;
    if (prior) {
      const active = new Set(accounts.map(a => a.id));
      const returned = [...bills.values()];
      const archived = new Set();
      for (const b of prior.bills || []) {
        if (!active.has(b.account) || bills.has(b.id) ||
            returned.some(current => current.account === b.account && current.due === b.due && current.currency === b.currency)) continue;
        bills.set(b.id,b);
        archived.add(b.id);
      }
      for (const t of prior.transactions) {
        if (archived.has(t.billId) && !transactions.has(t.id)) transactions.set(t.id,t);
      }
    }
    // Desde quando há valor não detalhado: a data em que ele apareceu, mantida nas coletas seguintes.
    const today = localDay(Date.now());
    const listing = {accounts,bills:[...bills.values()],transactions:[...transactions.values()]};
    for (const account of accounts) {
      const before = prior?.accounts?.find(a => a.id === account.id)?.unlisted;
      // A parcela deduzida segue valendo nas coletas seguintes, até a instituição numerar a parcela.
      for (const t of listing.transactions) {
        const was = prior?.transactions?.find(p => p.id === t.id && p.inferred);
        if (was && loose(account,t)) Object.assign(t,{installment:1,installments:was.installments,purchaseDate:was.purchaseDate,laterAmount:was.laterAmount,inferred:true});
      }
      // Coleta de antes da 1.5.10, sem a lista das compras já conhecidas: vale qualquer compra.
      if (before) inferInstallments(account,listing,today,new Set(before.known));
      const amount = unlistedAmount(account,listing,today);
      if (amount) account.unlisted = {amount,since:before?.since ?? today,
        known:before?.known ?? listing.transactions.filter(t => loose(account,t)).map(t => t.id)};
    }
    const positions = await collect(get,'/investments',{itemId:item.id});
    const gone = new Set(prior?.gone || []);
    const previous = new Map((prior?.holdings || []).map(h => [h.id,h]));
    // Posições descartadas por versões anteriores sem prova de resgate voltam a ser conferidas.
    for (const h of recentHoldings(db,item.id)) if (!previous.has(h.id) && !gone.has(h.id)) previous.set(h.id,h);
    const holdings = [];
    const keep = (h,due) => {
      const lastSeen = h.lastSeen || saved?.updated;
      if (Date.now()-Date.parse(lastSeen) > staleDays*86400000) gone.add(h.id);
      else holdings.push({...h,due:due ?? h.due,stale:true,lastSeen});
    };
    for (const p of positions) {
      if (!p.id) throw new Error('Posição de investimento incompleta.');
      const cached = previous.get(p.id);
      previous.delete(p.id);
      // A Pluggy às vezes marca como resgatada uma posição que continua na corretora. Só aceita o
      // resgate com rastro; sem ele, mantém o último saldo conhecido.
      if (p.status === 'TOTAL_WITHDRAWAL') {
        if (!held(cached) || await redeemed(get,cached,p.dueDate,transactions)) gone.add(p.id);
        else keep(cached,p.dueDate?.slice(0,10));
        continue;
      }
      gone.delete(p.id);
      holdings.push({id:p.id,name:p.name || cached?.name || 'Investimento',currency:p.currencyCode || cached?.currency,
        net:cents(p.balance) ?? cached?.net ?? null,gross:cents(p.amount) ?? cached?.gross ?? null,due:p.dueDate?.slice(0,10) || cached?.due,
        stale:p.balance == null, lastSeen:p.balance == null ? cached?.lastSeen ?? saved?.updated : new Date().toISOString()});
    }
    for (const h of previous.values()) {
      if (!held(h)) continue;
      if (await redeemed(get,h,h.due,transactions)) gone.add(h.id);
      else keep(h);
    }
    records.push([item.id,institution,JSON.stringify({accounts,bills:[...bills.values()],transactions:[...transactions.values()],holdings,gone:[...gone]})]);
  }
  const stamp = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const put = db.prepare('INSERT OR REPLACE INTO snapshots VALUES(?,?,?)');
    const recordHistory = db.prepare(`INSERT INTO portfolio_history VALUES (?,?,?)
      ON CONFLICT(item,day) DO UPDATE SET payload=excluded.payload`);
    const rename = db.prepare('UPDATE connections SET institution=? WHERE id=?');
    for (const [id,institution,payload] of records) {
      put.run(id,payload,stamp);
      const {accounts,holdings} = JSON.parse(payload);
      recordHistory.run(id,localDay(stamp),JSON.stringify({accounts,holdings}));
      rename.run(institution,id);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
