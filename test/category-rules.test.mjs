import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { initFinance, overview, editFinance, ruleChanges } from '../finance.mjs';

const catalogSize = JSON.parse(readFileSync(new URL('../default-rules.json', import.meta.url))).length;

test('catálogo completo, prioridade pessoal e reimportação sem duplicatas', () => {
  const db = new DatabaseSync(':memory:');
  initFinance(db);
  const tx = {id:'test', description:'NETFLIX mensal', amount:-1900, date:'2026-04-10', providerCategory:''};
  db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run('item', JSON.stringify({accounts:[],holdings:[],transactions:[tx]}),tx.date);
  const category = data => data.categories.find(c => c.id === data.transactions[0].category)?.name;
  const initial = overview(db);
  assert.equal(initial.catalogRules.length,catalogSize);
  assert.ok(initial.catalogRules.every(r => r.status === 'Ativa'));
  assert.equal(category(initial),'Assinaturas');
  const rule = {name:'Streaming pessoal',conditions_op:'and',priority:1,is_active:true,
    conditions:[{field:'amount',op:'lt',value:'0'},{field:'description',op:'starts_with',value:'netflix'}],
    actions:[{op:'set_category',value:'Cinema em casa'}]};
  const payload = {format:'moneta-categorization-rules',version:1,rules:[rule]};
  editFinance(db,'/api/rules/import',{...payload,applyExisting:false});
  assert.equal(category(overview(db)),'Assinaturas');
  const later = {...tx,id:'later',date:'2026-03-01'};
  db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run('second',JSON.stringify({accounts:[],holdings:[],transactions:[later]}),tx.date);
  const before = overview(db);
  const newCategory = before.categories.find(c => c.name === 'Cinema em casa').id;
  assert.equal(before.transactions.find(t => t.id === later.id).category,newCategory);
  editFinance(db,'/api/assignment',{id:later.id,category:initial.categories.find(c => c.name === 'Compras').id});
  assert.throws(() => editFinance(db,'/api/rules/apply',{}), /Confirme/);
  assert.equal(category(overview(db)),'Assinaturas');
  const imported = overview(db).catalogRules;
  assert.equal(imported.find(r => r.name === 'Streaming pessoal').imported,true);
  assert.equal(imported.filter(r => r.imported).length,1);
  const preview = ruleChanges(db);
  const ids = name => before.categories.find(c => c.name === name).id;
  assert.equal(preview.total,2);
  assert.deepEqual(preview.changes.map(c => [c.id,c.from,c.to]),[[tx.id,ids('Assinaturas'),ids('Cinema em casa')]]);
  assert.throws(() => editFinance(db,'/api/rules/apply',{confirmed:true,token:'outra prévia'}), e => e.status === 409);
  assert.equal(category(overview(db)),'Assinaturas');
  assert.deepEqual(editFinance(db,'/api/rules/apply',{confirmed:true,token:preview.token}),{total:2,changed:1});
  assert.deepEqual(ruleChanges(db).changes,[]);
  assert.equal(category(overview(db)),'Cinema em casa');
  assert.deepEqual(editFinance(db,'/api/rules/apply',{confirmed:true}),{total:2,changed:0});
  editFinance(db,'/api/rules/import',{...payload,applyExisting:true});
  assert.ok(overview(db).transactions.find(t => t.id === later.id).manual);
  editFinance(db,'/api/rules/import',payload);
  initFinance(db);
  assert.equal(overview(db).catalogRules.length,catalogSize+1);
  assert.equal(category(overview(db)),'Cinema em casa');
  rule.is_active=false;
  editFinance(db,'/api/rules/import',payload);
  assert.equal(category(overview(db)),'Assinaturas');
  db.close();
});

test('uma alternativa por descrição basta para OU com favorecido indisponível, mas não para E', () => {
  const db = new DatabaseSync(':memory:');
  initFinance(db);
  const tx = {id:'one',description:'Fibra local',amount:-1234,date:'2026-11-02',providerCategory:''};
  db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run('item',JSON.stringify({accounts:[],holdings:[],transactions:[tx]}),tx.date);
  const rule = {name:'Internet',conditions_op:'or',conditions:[
    {field:'payee_id',op:'equals',value:'external-id'}, {field:'description',op:'contains',value:'fibra'}],
    priority:1,is_active:true,actions:[{op:'set_category',value:'Moradia'}]};
  const payload = {format:'moneta-categorization-rules',version:1,rules:[rule]};
  editFinance(db,'/api/rules/import',payload);
  assert.equal(overview(db).transactions[0].category,overview(db).categories.find(c=>c.name==='Moradia').id);
  rule.conditions_op='and';
  editFinance(db,'/api/rules/import',payload);
  assert.equal(overview(db).transactions[0].category,null);
  editFinance(db,'/api/settings/currency',{currency:'EUR'});
  initFinance(db);
  assert.equal(overview(db).currency,'EUR');
  db.close();
});

test('pagamento da XP entra na fatura mesmo com recebimento pendente no cartão', async () => {
  const {summarize} = await import('../public/report.mjs');
  const {cardPeriod} = await import('../public/card-periods.mjs');
  const db = new DatabaseSync(':memory:');
  initFinance(db);
  const day = '2026-11-10', month = '2026-11';
  const accounts = ['BANK','CREDIT'].map(type => ({id:type,type,currency:'BRL',institution:'XP'}));
  const bank = {id:'p',description:'Pagamento para BANCO XP S.A',date:day,currency:'BRL',amount:-40000,account:'BANK',providerCategory:'Transfers'};
  const receipt = {...bank,id:'r',account:'CREDIT',amount:40000,description:'Pagamento Efetuado  ',pending:true};
  const write = db.prepare('INSERT OR REPLACE INTO snapshots VALUES(?,?,?)');
  for (const pending of [true,false]) {
    for (const description of ['Pagamento para BANCO XP S.A','Pagamento para BANCO XP S A']) {
      write.run('xp',JSON.stringify({accounts,holdings:[],transactions:[{...bank,description},{...receipt,pending},
        {...bank,id:'pix',description:'PIX para Banco XP',amount:-350}]}),day);
      const data = overview(db);
      const category = data.categories.find(c => c.key === 'pagamento de fatura').id;
      assert.equal(data.transactions.find(t => t.id === 'p').category,category);
      assert.equal(data.transactions.find(t => t.id === 'r').category,category);
      const summary = summarize(data,month,'BRL',day);
      assert.deepEqual([summary.invoices,summary.debit,summary.spent],[40000,350,40350]);
      assert.equal(cardPeriod(data,accounts[1],month,day).paid,40000);
    }
  }
  db.close();
});

test('editar uma regra padrão preserva sua identidade e aplica a nova condição', () => {
  const db = new DatabaseSync(':memory:');
  initFinance(db);
  const tx = {id:'one',description:'Corrida local',date:'2026-11-01',amount:-1000,providerCategory:''};
  db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run('i',JSON.stringify({accounts:[],holdings:[],transactions:[tx]}),tx.date);
  const before = overview(db);
  const rule = before.catalogRules.find(r => r.name === 'Aplicativos de transporte');
  const category = before.categories.find(c => c.name === 'Lazer').id;
  const update = {key:rule.key,name:'Corridas locais',category,active:true,priority:1,mode:'or',values:['Corrida local']};
  editFinance(db,'/api/rules/edit',update);
  initFinance(db);
  const after = overview(db);
  assert.equal(after.catalogRules.length,before.catalogRules.length);
  assert.equal(after.catalogRules.find(r => r.key === rule.key).name,update.name);
  assert.equal(after.transactions[0].category,category);
  editFinance(db,'/api/rules/edit',{...update,active:false});
  assert.equal(overview(db).transactions[0].category,null);
  editFinance(db,'/api/rules',{term:'Padaria',category});
  const local = overview(db).rules[0];
  editFinance(db,'/api/rules/edit',{id:local.id,term:'Corrida',category});
  assert.equal(overview(db).transactions[0].category,category);
  db.close();
});

test('regras combinam documento do destinatário e grupos E/OU', () => {
  const db = new DatabaseSync(':memory:');
  initFinance(db);
  editFinance(db,'/api/categories',{name:'Saúde por documento'});
  const category = overview(db).categories.find(c => c.name === 'Saúde por documento').id;
  const rows = [
    ['a','Farmácia',-1000,'12345678901'],
    ['b','Consulta',-1000,'12345678901'],
    ['c','Farmácia',1000,'12345678901'],
    ['d','Farmácia',-1000,'12345678902'],
    ['e','Supermercado',-1000,'12345678901'],
  ].map(([id,description,amount,receiverDocument]) => ({id,description,amount,receiverDocument,providerCategory:'',date:'2026-11-01'}));
  db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run('i',JSON.stringify({accounts:[],holdings:[],transactions:rows}),'2026-11-01');
  const conditions = [{field:'receiver_document',op:'equals',value:'123.456.789-01'},
    {op:'or',conditions:['farmacia','consulta'].map(value => ({field:'description',op:'contains',value}))}];
  const created = editFinance(db,'/api/rules',{name:'Despesas de saúde',category,mode:'and',conditions});
  assert.deepEqual(created.changes.map(c => c.id),['a','b']);
  editFinance(db,'/api/rules/history',{id:created.id});
  assert.deepEqual(overview(db).transactions.filter(t => t.category === category).map(t => t.id),['a','b']);
  assert.ok(overview(db).transactions.every(t => !Object.hasOwn(t,'receiverDocument')));
  db.close();
});

test('regra criada pela transação herda o CPF ou CNPJ do destinatário sem expô-lo', () => {
  const db = new DatabaseSync(':memory:');
  initFinance(db);
  editFinance(db,'/api/categories',{name:'Aluguel por documento'});
  const category = overview(db).categories.find(c => c.name === 'Aluguel por documento').id;
  const rows = [
    ['a','Pix enviado',-1000,'12345678000190'],
    ['b','Pix enviado',-1000,'12345678000271'],
    ['c','Pix enviado',-1000,null],
  ].map(([id,description,amount,receiverDocument]) => ({id,description,amount,receiverDocument,providerCategory:'',date:'2026-11-01'}));
  db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run('i',JSON.stringify({accounts:[],holdings:[],transactions:rows}),'2026-11-01');
  assert.deepEqual(overview(db).transactions.map(t => t.receiverKind),['CNPJ','CNPJ',undefined]);
  const conditions = [{field:'description',op:'contains',value:'pix'},{field:'receiver_document',op:'equals',value:'',fromTransaction:true}];
  editFinance(db,'/api/transaction',{id:'a',note:'',category,rule:{name:'Aluguel',mode:'and',conditions}});
  assert.deepEqual(overview(db).transactions.filter(t => t.category === category).map(t => t.id),['a']);
  assert.equal(overview(db).rules[0].conditions[1].value,'12345678000190');
  assert.throws(() => editFinance(db,'/api/transaction',{id:'c',note:'',category,rule:{name:'Sem documento',mode:'and',conditions}}),/não tem o CPF ou CNPJ/);
  db.close();
});

test('regra nova vale para transações novas e só alcança o histórico quando aplicada', () => {
  const db = new DatabaseSync(':memory:');
  initFinance(db);
  editFinance(db,'/api/categories',{name:'Padaria'});
  const padaria = overview(db).categories.find(c => c.name === 'Padaria').id;
  const insert = (item,transactions) => db.prepare('INSERT OR REPLACE INTO snapshots VALUES(?,?,?)')
    .run(item,JSON.stringify({accounts:[],holdings:[],transactions}),'2026-11-01');
  const old = ['a','b','c'].map(id => ({id,description:id === 'c' ? 'Posto' : 'Padaria Pão Quente',amount:-1000,providerCategory:'',date:'2026-11-01'}));
  insert('i',old);
  editFinance(db,'/api/assignment',{id:'b',category:overview(db).categories.find(c => c.key === 'mercado').id});
  const category = id => overview(db).transactions.find(t => t.id === id).category;
  const before = category('a');
  // A transação com categoria manual e a que a regra não alcança ficam fora da prévia.
  const created = editFinance(db,'/api/rules',{term:'pao quente',category:padaria});
  assert.deepEqual(created.changes.map(c => [c.id,c.from,c.to]),[['a',before,padaria]]);
  assert.equal(category('a'),before);
  insert('j',[{id:'d',description:'Padaria Pão Quente',amount:-500,providerCategory:'',date:'2026-11-05'}]);
  assert.equal(category('d'),padaria);
  // A revisão geral do histórico também alcança a regra que ficou só para as novas.
  assert.deepEqual(ruleChanges(db).changes.map(c => c.id),['a']);
  assert.deepEqual(editFinance(db,'/api/rules/history',{id:created.id}),{changed:1});
  assert.equal(category('a'),padaria);
  assert.throws(() => editFinance(db,'/api/rules/history',{id:1}),/desconhecida/);
  // Criada pela transação, a regra mostra as outras transações que ela mudaria.
  editFinance(db,'/api/categories',{name:'Combustível'});
  const fuel = overview(db).categories.find(c => c.name === 'Combustível').id;
  insert('k',[{id:'e',description:'Posto',amount:-2000,providerCategory:'',date:'2026-11-06'}]);
  const fromTx = editFinance(db,'/api/transaction',{id:'e',note:'',category:fuel,rule:{name:'Posto',mode:'and',conditions:[{field:'description',op:'contains',value:'posto'}]}});
  assert.deepEqual(fromTx.changes.map(c => c.id),['c']);
  editFinance(db,'/api/rules/remove',{id:fromTx.id});
  assert.equal(db.prepare('SELECT count(*) AS n FROM rule_skips').get().n,0);
  db.close();
});

test('prioridade de 1 a 10 decide entre regras que se sobrepõem', () => {
  const db = new DatabaseSync(':memory:');
  initFinance(db);
  for (const name of ['Geral','Específica']) editFinance(db,'/api/categories',{name});
  const id = name => overview(db).categories.find(c => c.name === name).id;
  db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run('i',JSON.stringify({accounts:[],holdings:[],
    transactions:[{id:'a',description:'Uber viagem',amount:-1000,providerCategory:'',date:'2026-11-01'}]}),'2026-11-01');
  for (const rule of [{term:'uber',category:id('Geral')},{term:'uber viagem',category:id('Específica'),priority:1}])
    editFinance(db,'/api/rules/history',{id:editFinance(db,'/api/rules',rule).id});
  assert.equal(overview(db).transactions[0].category,id('Específica'));
  const rule = overview(db).rules.find(r => r.term === 'uber viagem');
  editFinance(db,'/api/rules/edit',{id:rule.id,term:'uber viagem',category:id('Específica'),priority:9});
  assert.equal(overview(db).transactions[0].category,id('Geral'));
  assert.throws(() => editFinance(db,'/api/rules',{term:'x',category:id('Geral'),priority:11}),/de 1 a 10/);
  const catalog = overview(db).catalogRules;
  assert.ok(catalog.every(r => r.level >= 1 && r.level <= 10));
  db.close();
});

test('categorias duplicadas mesclam atribuições e exclusões permanecem após reiniciar', () => {
  const db = new DatabaseSync(':memory:');
  initFinance(db);
  const duplicate = db.prepare('INSERT INTO categories(name,key,custom,internal) VALUES(?,?,0,0)').run('Salário & Renda','salario & renda').lastInsertRowid;
  db.prepare('INSERT INTO assignments VALUES(?,?)').run('tx',duplicate);
  initFinance(db);
  const data = overview(db);
  const salary = data.categories.find(c => c.key === 'salario');
  assert.equal(db.prepare('SELECT category FROM assignments WHERE tx=?').get('tx').category,salary.id);
  assert.equal(data.categories.filter(c => /salário/i.test(c.name)).length,1);
  assert.equal(data.categories.filter(c => /transferências/i.test(c.name)).length,1);
  const rule = data.catalogRules.find(r => r.category === salary.id);
  editFinance(db,'/api/rules/remove',{key:rule.key});
  editFinance(db,'/api/categories/remove',{id:salary.id});
  initFinance(db);
  assert.ok(!overview(db).categories.some(c => c.id === salary.id));
  assert.ok(!overview(db).catalogRules.some(r => r.key === rule.key));
  db.close();
});
