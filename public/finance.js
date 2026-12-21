import {cardCycle, cardPeriod, shift, unlistedRows} from './card-periods.mjs';
import {addDays, availableLimit, bestMoment, simulate} from './forecast.mjs';
import { renderPortfolio } from './portfolio.js';
import { localDateField } from './date-field.mjs';
import { showGuide } from './guide.js';
import { summarize, spending, purchases } from './report.mjs';
import { setupDrawer } from './drawer.mjs';
import { setupAppearance } from './appearance.mjs';
setupDrawer();
const $ = selector => document.querySelector(selector);
const month = $('#month'), currency = $('#currency');
function currentMonth() {
  const now = new Date();
  return now.getFullYear()+'-'+String(now.getMonth()+1).padStart(2,'0');
}
month.value = currentMonth();
let data, request, notify;
let overviewTab = 'monthly', historyRequest, ledgerScope, ledgerLink;
const tag = (name, text) => {
  const element = document.createElement(name);
  if (text != null) element.textContent = text;
  return element;
};
function choices(select, options) {
  const before = select.value;
  select.replaceChildren(...options.map(([value,title]) => new Option(title,String(value))));
  if (options.some(([value]) => String(value) === before)) select.value = before;
}
// No celular, a Moneta sempre abre com os valores ocultos; um toque no olho mostra.
let hiddenAmounts = matchMedia('(max-width:780px)').matches || localStorage.getItem('moneta-hide-amounts') === 'true';
const money = n => hiddenAmounts ? '••••' : n == null ? 'Indisponível' : (n === 0 ? 0 : n/100).toLocaleString('pt-BR',{style:'currency',currency:currency.value});
const accountName = a => [a.institution,a.name,a.last4 && '••\u00a0'+a.last4].filter(Boolean).join(' · ');
// Rótulo curto: instituição e tipo de conta, com o final do número só quando o tipo não basta.
const accountLabel = a => [a.institution,a.kind || (a.type === 'CREDIT' ? 'Cartão' : a.name && a.name.toLocaleLowerCase() !== a.institution?.toLocaleLowerCase() ? a.name : ''),
  (a.type === 'CREDIT' || !a.kind) && a.last4 && '••\u00a0'+a.last4].filter(Boolean).join(' · ');
const categoryName = id => id === 'invoice' ? 'Fatura sem detalhamento' : id === 'invoices' ? 'Faturas de cartão' : data.categories.find(c => c.id === id)?.name || 'Sem categoria';
function categoryColor(id) {
  return data.categories.find(c => c.id === id)?.color || (id === 'invoice' || id === 'invoices' ? 'var(--invoice)' : 'var(--muted)');
}
function categoryLabel(id) {
  const label = tag('span',categoryName(id));
  label.className = 'category-label';
  label.style.setProperty('--category-color',categoryColor(id));
  return label;
}
function metrics(values) {
  const grid = tag('div');
  grid.className = 'metrics';
  for (const [title,amount,tone] of values) {
    const box = tag('article');
    if (tone) box.className = tone;
    box.append(tag('span',title),tag('strong',money(amount)));
    grid.append(box);
  }
  return grid;
}
// No celular, cada linha vira um cartão: o item principal à esquerda, o valor à direita e os
// demais campos numa linha menor embaixo. As classes dizem o papel de cada coluna.
function table(headers, rows, empty, {labeled = false} = {}) {
  if (!rows.length) return tag('p',empty);
  const wrap = tag('div'), t = tag('table'), heading = t.createTHead().insertRow();
  wrap.className = 'scroll'+(labeled ? ' labeled' : ''); wrap.append(t);
  for (const h of headers) heading.append(tag('th',h));
  const title = headers.findIndex(h => ['Descrição','Vale','Regra'].includes(h));
  const main = title >= 0 ? title : headers.indexOf('Categoria');
  const roles = headers.map((h,i) => i === main ? 'cell-title' : h === 'Valor' ? 'cell-value' : h === 'Ações' ? 'cell-actions' : 'cell-meta');
  const firstMeta = roles.indexOf('cell-meta');
  const body = t.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    row.forEach((v,i) => {
      const cell = tr.insertCell();
      cell.className = roles[i]+(i === firstMeta ? ' first' : '')+(v === '—' ? ' empty' : '');
      cell.dataset.label = headers[i];
      cell.append(v instanceof Node ? v : String(v));
    });
    const gap = tr.insertCell();
    gap.className = 'cell-break';
    gap.setAttribute('aria-hidden','true');
  }
  return wrap;
}
// Ordenação por coluna: crescente, decrescente e de volta à ordem padrão a cada clique.
const sorting = new Map();
const collator = new Intl.Collator('pt-BR',{numeric:true,sensitivity:'base'});
const compare = (a,b) => typeof a === 'number' && typeof b === 'number' ? a-b : collator.compare(String(a ?? ''),String(b ?? ''));
function sortableTable(id, columns, items, empty, render) {
  const state = sorting.get(id);
  const key = state && columns[state.column]?.sort;
  const ordered = key ? [...items].sort((a,b) => compare(key(a),key(b))*state.direction) : items;
  const wrap = table(columns.map(c => c.title),ordered.map(item => columns.map(c => c.cell(item))),empty,{labeled:true});
  const heading = wrap.querySelector('thead tr');
  if (!heading) return wrap;
  wrap.dataset.table = id;
  columns.forEach((column,index) => {
    if (!column.sort) return;
    const th = heading.children[index], active = state?.column === index;
    const direction = active ? (state.direction > 0 ? 'ascending' : 'descending') : 'none';
    th.setAttribute('aria-sort',direction);
    const control = tag('button',column.title), arrow = tag('span',{ascending:'↑',descending:'↓',none:'↕'}[direction]);
    arrow.setAttribute('aria-hidden','true');
    control.type = 'button';
    control.className = 'sort';
    control.title = !active ? 'Ordenar por '+column.title.toLocaleLowerCase('pt-BR') : state.direction > 0 ? 'Ordenar de forma decrescente' : 'Voltar à ordem padrão';
    control.append(arrow);
    control.onclick = () => {
      if (!active) sorting.set(id,{column:index,direction:1});
      else if (state.direction > 0) sorting.set(id,{column:index,direction:-1});
      else sorting.delete(id);
      render();
      document.querySelector(`[data-table="${id}"] th:nth-child(${index+1}) .sort`)?.focus();
    };
    th.replaceChildren(control);
  });
  return wrap;
}
function hue(color) {
  const [r,g,b] = [1,3,5].map(i => parseInt(color.slice(i,i+2),16)/255);
  const max = Math.max(r,g,b), range = max-Math.min(r,g,b);
  if (!range) return -1;
  const h = max === r ? (g-b)/range : max === g ? (b-r)/range+2 : (r-g)/range+4;
  return (h*60+360)%360;
}
const periodRows = () => data.transactions.filter(t => t.date.startsWith(month.value || 'invalid') && t.currency === currency.value);
const allMonths = () => $('#ledger-period').value === 'all';
const sum = (list, value) => list.reduce((total,row) => total + value(row),0);
function report() {
  const loaded = data.sources.length > 0 || data.accounts.some(a => a.type === 'CASH' && a.currency === currency.value);
  const period = month.value || 'invalid';
  const summary = summarize(data,period,currency.value);
  const amount = value => loaded ? money(value) : '—';
  $('#net-worth').textContent = amount(summary.net);
  // Composição logo abaixo do patrimônio: o que está investido, o que está nas contas e o que sai no crédito.
  const datedCredit = data.accounts.some(a => a.currency === currency.value && a.usedAsOf);
  $('#net-worth-parts').replaceChildren(...!loaded ? [] : [
    ['Investido (bruto)',summary.investedGross],['Em contas',summary.cash],['Crédito a pagar'+(datedCredit ? ' (com saldo anterior)' : ''),summary.credit,true],
  ].map(([name,value,debt]) => tag('span',name+' '+(debt && value ? '− ' : '')+amount(value))));
  const result = summary.income - summary.spent;
  const indicators = metrics([
    ['Receita', loaded ? summary.income : null],
    ['Despesas', loaded ? summary.spent : null],
    ['Resultado do mês', loaded ? result : null,loaded && result ? (result > 0 ? 'result-positive' : 'result-negative') : null],
  ]);
  // Mês atual: soma das faturas ainda abertas dos cartões, ao lado do resultado.
  const today = new Date().toLocaleDateString('en-CA');
  if (loaded && period === today.slice(0,7)) {
    const open = data.accounts.filter(a => a.type === 'CREDIT' && a.currency === currency.value).map(card => {
      const current = cardPeriod(data,card,period,today);
      const bill = current.openMonth && cardPeriod(data,card,current.openMonth,today);
      return bill?.open && bill.amount != null ? bill : null;
    }).filter(Boolean);
    if (open.length) {
      const label = open.some(bill => bill.estimated) ? 'Fatura em aberto (estimada)' : 'Fatura em aberto';
      indicators.append(metrics([[label,sum(open,bill => bill.remaining),'invoice-metric']]).firstChild);
      indicators.classList.add('with-invoice');
      const advance = sum(open,bill => bill.advance);
      const note = tag('small',(open.length === 1 ? '1 cartão' : open.length+' cartões')+(advance ? ' · '+money(advance)+' já adiantados' : ''));
      note.className = 'expense-detail';
      indicators.lastChild.append(note);
    }
  }
  const detail = tag('small');
  detail.className = 'expense-detail';
  // Cada parcela leva o próprio "+", para a quebra de linha não deixar o sinal sozinho no fim.
  const part = (text, tone) => {
    const item = tag('em');
    item.append(tag('i','+'),tag('b',text));
    if (tone) item.className = tone;
    return item;
  };
  detail.append(tag('b','Débito '+amount(summary.debit)),part('Faturas '+amount(summary.invoices),'invoice-part'));
  if (summary.cashSpent) detail.append(part('Dinheiro '+amount(summary.cashSpent)));
  if (summary.voucherSpent) detail.append(part('Vales '+amount(summary.voucherSpent)));
  indicators.children[1].append(detail);
  $('#month-metrics').replaceChildren(indicators);
  $('#bill-note').textContent = !loaded ? '' : [
    summary.projected ? 'O total inclui '+money(summary.projected)+' em faturas estimadas.' : '',
    summary.inferred ? 'Parte da composição da fatura foi estimada pelas compras do cartão e pelo valor pago.' : '',
    summary.invoiceFallback ? 'Para faturas sem total disponível, usamos o pagamento identificado.' : '',
    summary.missingBills ? 'Há cartão sem fatura informada para o mês. O resultado inclui apenas os valores disponíveis.' : ''
  ].filter(Boolean).join(' ');
  const flow = $('#flow');
  flow.replaceChildren();
  if (month.value) {
    const [year,number] = month.value.split('-').map(Number);
    const series = Array.from({length:6}, (_,i) => {
      const date = new Date(year,number-6+i,1);
      const key = date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0');
      const values = summarize(data,key,currency.value);
      return {date, income:values.income, spent:values.spent,invoices:values.invoices,cashSpent:values.cashSpent,voucherSpent:values.voucherSpent};
    });
    const extra = [series.some(p => p.cashSpent) && 'dinheiro',series.some(p => p.voucherSpent) && 'vales'].filter(Boolean);
    $('.legend span:nth-child(2)').textContent = 'Débito'+(extra.length ? (extra.length > 1 ? ', '+extra[0]+' e ' : ' e ')+extra.at(-1) : '');
    const peak = Math.max(1,...series.flatMap(point => [point.income,point.spent]));
    for (const point of series) {
      const col = tag('div'), bars = tag('div');
      const label = point.date.toLocaleDateString('pt-BR',{month:'short'}).replace('.','');
      col.title = label+' · Receitas '+amount(point.income)+' · Despesas '+amount(point.spent)+' · Faturas '+amount(point.invoices);
      col.setAttribute('aria-label',col.title);
      col.tabIndex = 0;
      pickMonth(col,point.date);
      bars.className = 'bars';
      for (const [index,value] of [point.income,point.spent].entries()) {
        const bar = tag('i');
        bar.style.height = (value/peak*100)+'%';
        if (index === 1 && value > 0) {
          const invoice = tag('b');
          invoice.className = 'flow-invoice';
          invoice.style.height = (100*point.invoices/value)+'%';
          bar.append(invoice);
        }
        bars.append(bar);
      }
      col.append(bars,tag('small',label)); flow.append(col);
    }
  }
  if (!loaded) {
    const link = tag('a','Configurar conexões ↗');
    link.href = '#conexoes';
    flow.append(link);
  }
  const breakdown = $('#breakdown');
  breakdown.replaceChildren();
  const invoicesOnly = $('#expense-scope').value === 'invoice';
  const categories = invoicesOnly ? summary.invoiceByCategory : summary.byCategory;
  for (const [id,value] of [...categories].filter(([,v]) => v !== 0).sort((a,b) => b[1]-a[1])) {
    const row = tag('div'), track = tag('progress');
    track.max = Math.max(1,invoicesOnly ? summary.invoices : summary.spent); track.value = Math.max(0,value);
    track.style.setProperty('--category-color',categoryColor(id));
    track.setAttribute('aria-label',categoryName(id));
    const link = tag('a');
    const invoiceTotal = id === 'invoices';
    link.href = '#transacoes?'+new URLSearchParams(invoiceTotal ? {mes:period,origem:'faturas'} :
      {mes:period,categoria:String(id ?? 'none'),origem:invoicesOnly ? 'faturas' : 'despesas'});
    link.title = invoiceTotal ? 'Ver as compras das faturas deste mês' : 'Ver lançamentos de '+categoryName(id)+' no resumo deste mês';
    link.append(categoryLabel(id));
    row.append(link,tag('strong',money(value)),track);
    breakdown.append(row);
  }
  if (!breakdown.childElementCount) breakdown.append(tag('p',invoicesOnly ? 'Nenhuma fatura neste mês.' : 'Nenhuma despesa efetivada neste mês.'));
  $('#recent').replaceChildren(table(['Data','Descrição','Valor'],periodRows().slice(0,5).map(t =>
    [formatDate(t.date),t.description,money(t.amount)]),'Nenhum lançamento neste período.'));
  const position = $('#position'); position.replaceChildren();
  for (const [name,value] of [['Patrimônio bruto',summary.gross],['Investimentos líquidos',summary.invested],['Dívida de cartões',summary.credit]]) {
    position.append(tag('dt',name),tag('dd',amount(value)));
  }
}
// Clicar numa coluna dos gráficos mensais leva o seletor de mês para aquele mês.
function pickMonth(col, date) {
  const key = date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0');
  col.onclick = () => {
    if (month.value === key) return;
    month.value = key;
    month.dispatchEvent(new Event('input'));
  };
  col.onkeydown = event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    col.onclick();
  };
}
// Gasto mensal: cada compra no mês em que foi feita (cartão pela data da compra, parceladas com o total).
function showSpending() {
  const loaded = data.sources.length > 0 || data.accounts.some(a => a.type === 'CASH' && a.currency === currency.value);
  const period = month.value || 'invalid';
  const all = purchases(data,currency.value);
  const current = spending(data,period,currency.value,undefined,all);
  const series = [];
  if (month.value) {
    const [year,number] = month.value.split('-').map(Number);
    for (let i = 0; i < 6; i++) {
      const date = new Date(year,number-6+i,1);
      const key = date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0');
      series.push({date,total:spending(data,key,currency.value,undefined,all).total});
    }
  }
  const previous = series.slice(0,-1).filter(p => p.total);
  const average = previous.length ? Math.round(sum(previous,p => p.total)/previous.length) : null;
  const [topId,topValue] = [...current.byCategory].sort((a,b) => b[1]-a[1])[0] || [];
  $('#spending-metrics').replaceChildren(metrics([
    ['Gasto no mês', loaded ? current.total : null],
    ['Média dos meses anteriores', loaded ? average : null],
    [topValue ? 'Maior categoria: '+categoryName(topId) : 'Maior categoria', loaded && topValue ? topValue : null],
  ]));
  const flow = $('#spending-flow');
  flow.replaceChildren();
  const peak = Math.max(1,...series.map(p => p.total));
  for (const point of series) {
    const col = tag('div'), bars = tag('div'), bar = tag('i');
    const label = point.date.toLocaleDateString('pt-BR',{month:'short'}).replace('.','');
    col.title = label+' · Gasto '+(loaded ? money(point.total) : '—');
    col.setAttribute('aria-label',col.title);
    col.tabIndex = 0;
    pickMonth(col,point.date);
    bars.className = 'bars';
    bar.style.height = (point.total/peak*100)+'%';
    bars.append(bar);
    col.append(bars,tag('small',label));
    flow.append(col);
  }
  const breakdown = $('#spending-breakdown');
  breakdown.replaceChildren();
  for (const [id,value] of [...current.byCategory].filter(([,v]) => v > 0).sort((a,b) => b[1]-a[1])) {
    const row = tag('div'), track = tag('progress');
    track.max = Math.max(1,current.total); track.value = value;
    track.style.setProperty('--category-color',categoryColor(id));
    track.setAttribute('aria-label',categoryName(id));
    const link = tag('a');
    link.href = '#transacoes?'+new URLSearchParams({mes:period,categoria:String(id ?? 'none'),origem:'compras'});
    link.title = 'Ver as compras de '+categoryName(id)+' neste mês';
    link.append(categoryLabel(id));
    row.append(link,tag('strong',money(value)),track);
    breakdown.append(row);
  }
  if (!breakdown.childElementCount) breakdown.append(tag('p','Nenhuma compra neste mês.'));
  $('#spending-top').replaceChildren(table(['Data','Descrição','Categoria','Valor'],current.rows.slice(0,8).map(p =>
    [formatDate(p.date),p.description+(p.installments ? ' ('+p.installments+'x)' : ''),categoryName(p.category),money(-p.amount)]),'Nenhuma compra neste mês.'));
}
let ledgerLimit = 100;
function ledger() {
  const query = $('#search').value.trim().toLocaleLowerCase();
  const selected = $('#filter-category').value;
  // A compra que a instituição já cobra no saldo do cartão, mas ainda não listou, aparece como pendente.
  const unlisted = unlistedRows(data,currency.value).filter(t => allMonths() || t.date.startsWith(month.value || 'invalid'));
  let transactions = [...unlisted,...(allMonths() ? data.transactions.filter(t => t.currency === currency.value) : periodRows())]
    .sort((a,b) => b.date.localeCompare(a.date));
  if (ledgerScope === 'compras') {
    // As compras do Gasto mensal: pela data da compra, parceladas com o valor total.
    transactions = spending(data,month.value,currency.value).rows.map(p => p.tx ? {...p.tx,date:p.date} :
      {...p,amount:-p.amount,description:p.description+(p.installments ? ' ('+p.installments+'x)' : ''),projected:!p.unlisted,parcelada:!!p.installments});
    transactions.sort((a,b) => b.date.localeCompare(a.date));
  } else if (ledgerScope) {
    const summary = summarize(data,month.value,currency.value);
    transactions = ledgerScope === 'faturas' ? summary.invoiceRows : summary.expenses;
    if (selected === 'invoice') {
      transactions = summary.invoiceByCategory.has('invoice') ? [{
        date:month.value+'-01',description:'Fatura sem detalhamento',category:'invoice',amount:-summary.invoiceByCategory.get('invoice'),projected:true
      }] : [];
    }
    transactions.sort((a,b) => b.date.localeCompare(a.date));
  }
  $('#ledger-context').hidden = !ledgerScope;
  $('#ledger-context-label').textContent = {faturas:'Compras das faturas do mês selecionado.',
    compras:'Compras feitas no mês selecionado, pela data da compra (parceladas com o valor total), como no Gasto mensal.'}[ledgerScope] ||
    'Despesas do mês selecionado fora das faturas de cartão.';
  $('#clear-ledger-context').textContent = ledgerScope === 'compras' ? 'Ver todas as transações do mês' : 'Ver transações pela data da compra';
  const rows = transactions.filter(t => (!$('#account').value || t.account === $('#account').value) &&
    (!selected || String(t.category ?? 'none') === selected) && t.description.toLocaleLowerCase().includes(query));
  const accounts = new Map(data.accounts.map(a => [a.id,accountName(a)]));
  const records = rows.slice(0,ledgerLimit).map(t => {
    const open = t.unlisted ? t.description : tag('button',t.description);
    if (!t.unlisted) {
      open.className = 'transaction-link';
      open.onclick = () => openTransaction(t);
    }
    const value = tag('span',money(t.amount));
    if (t.amount > 0) value.className = 'amount-income';
    return [t.category === 'invoice' || (t.projected && !t.parcelada) ? '—' : t.unlisted ? 'Desde '+formatDate(t.date) : formatDate(t.date),t.projected ? t.description : open,
      accounts.get(t.account) || '—',categoryLabel(t.category),t.projected ? (t.category === 'invoice' ? 'Sem detalhamento' : t.parcelada ? 'Parcelada' : 'Prevista') : t.pending?'Pendente':'Efetivada',value];
  });
  $('#ledger').replaceChildren(table(['Data','Descrição','Conta','Categoria','Situação','Valor'],records,'Nenhuma transação para estes filtros.'));
  if (rows.length > ledgerLimit) {
    const more = tag('button','Mostrar mais'); more.className = 'secondary show-more'; more.onclick = () => {ledgerLimit += 100; ledger();}; $('#ledger').append(more);
  }
}
const formatDate = value => value.split('-').reverse().join('/');
function openTransaction(tx) {
  const dialog = $('#tx-dialog'), form = $('#tx-form');
  const {category,note,createRule,ruleMode,rulePriority} = form.elements;
  form.reset();
  rulePriority.value = '5';
  $('#tx-error').textContent = '';
  $('#tx-title').textContent = tx.description;
  const account = data.accounts.find(a => a.id === tx.account);
  $('#tx-details').textContent = [formatDate(tx.date),account && accountName(account),money(tx.amount)].filter(Boolean).join(' · ');
  choices(category,[['','Seguir regras'+(tx.manual ? '' : ' · '+categoryName(tx.category))],...data.categories.map(c => [c.id,c.name])]);
  category.value = tx.manual ? String(tx.category) : '';
  note.value = tx.note || '';
  // A regra criada aqui aceita várias condições, como na página Regras. O CPF ou CNPJ, quando escolhido,
  // é o do destinatário desta transação (só saídas têm destinatário).
  const conditions = [{field:'description',op:'contains',value:tx.description.slice(0,100)}];
  conditionEditor($('#tx-conditions'),conditions,tx.amount < 0 && tx.receiverKind || null);
  function toggleRule() {
    // Desligado, o grupo fica desativado e não entra na validação do formulário.
    $('#tx-rule').hidden = $('#tx-rule').disabled = !createRule.checked;
    category.required = createRule.checked;
    if (createRule.checked && !category.value && tx.category) category.value = String(tx.category);
  }
  createRule.onchange = toggleRule;
  toggleRule();
  $('#tx-cancel').onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    const submit = form.querySelector('button:not([type])');
    submit.disabled = true;
    try {
      const created = await request('transaction',{id:tx.id,note:note.value,category:Number(category.value)||null,
        rule:createRule.checked ? {name:tx.description.slice(0,100),mode:ruleMode.value,priority:Number(rulePriority.value),conditions} : null});
      dialog.close();
      await refresh();
      notify('Transação salva.');
      offerHistory(created);
    } catch (error) { $('#tx-error').textContent = error.message; notify(error.message); }
    finally { submit.disabled = false; }
  };
  dialog.showModal();
}
function cardAmount(tx) {
  const value = tag('span',money(tx.amount));
  if (tx.amount < 0) value.className = 'purchase-amount';
  return value;
}
function cards() {
  const list = data.accounts.filter(a => ['CREDIT','BANK'].includes(a.type) && a.currency === currency.value);
  const cardName = a => [a.type === 'BANK' ? 'Débito' : 'Crédito',a.institution,a.kind || (a.name !== a.institution ? a.name : ''),a.last4 && '••\u00a0'+a.last4].filter(Boolean).join(' · ');
  choices($('#card'),list.map(a => [a.id,cardName(a)]));
  const card = list.find(a => a.id === $('#card').value);
  const pane = $('#card-detail');
  if (!card) {pane.replaceChildren(tag('p','Nenhum cartão ou conta sincronizada nesta moeda.')); return;}
  pane.replaceChildren(tag('h2',cardName(card)));
  if (!month.value) return;
  if (card.type === 'BANK') {
    const accountDebits = periodRows().filter(t => t.account === card.id && t.amount < 0);
    const debitPurchases = accountDebits.filter(t => /^(?:CARTAO|COMPRA_CARTAO|CARTAO_(?:DE_)?DEBITO|COMPRA_CARTAO_(?:DE_)?DEBITO)$/.test(t.operation) ||
      /^(?:compra (?:no |com )?(?:cartão (?:de )?)?d[eé]bito|compra cart[aã]o|rshop)\b/i.test(t.description));
    pane.append(metrics([['Saldo atual da conta',card.balance],['Compras no débito no mês',-sum(debitPurchases.filter(t => !t.pending),t => t.amount),'purchase-metric']]),
      tag('h2','Compras identificadas no débito'),table(['Data','Descrição','Categoria','Situação','Valor'],debitPurchases.map(t =>
        [formatDate(t.date),t.description,categoryName(t.category),t.pending?'Pendente':'Efetivada',cardAmount(t)]),'Nenhuma compra no cartão de débito identificada neste mês.'));
    return;
  }
  const day = new Date().toLocaleDateString('en-CA');
  const period = cardPeriod(data,card,month.value,day);
  const open = period.openMonth && cardPeriod(data,card,period.openMonth,day);
  const openLabel = open?.open ? 'Fatura em aberto'+(open.estimated ? ' (estimada)' : '')+' · '+period.openMonth.split('-').reverse().join('/') : 'Fatura atual em aberto';
  pane.append(metrics([[openLabel,open?.open ? open.remaining : null,'invoice-metric'],['Limite total',card.limit],['Limite utilizado',card.used]]));
  if (card.usedAsOf) {
    pane.append(tag('p','Limite utilizado em '+formatDate(card.usedAsOf)+'. Na coleta mais recente, a Pluggy retornou saldo do cartão zerado e limite utilizado calculado de '+money(card.reportedUsed)+'.'));
  }
  const status = period.official.length ? 'fechada' : period.open ? (period.estimated ? 'em aberto · estimada' : 'em aberto') : 'estimada';
  const [year,number] = month.value.split('-');
  pane.append(tag('h2','Fatura de '+number+'/'+year+(period.amount == null ? '' : ' · '+status)),
    tag('p',period.amount == null ? (period.paid ? 'Pagamento de fatura identificado no mês · '+money(period.paid) : 'Fatura indisponível para este período.') :
      money(period.amount)+(period.advance ? ' · '+money(period.advance)+' já adiantados · falta pagar '+money(period.remaining) : '')));
  if (!period.official.length && period.amount != null && period.dueDate) {
    pane.append(tag('p',[period.closingDate && 'Fechamento previsto em '+formatDate(period.closingDate),'Vencimento previsto em '+formatDate(period.dueDate)].filter(Boolean).join(' · ')));
  }
  for (const bill of period.official) {
    pane.append(tag('p',[bill.close && 'Fechamento em '+formatDate(bill.close),'Vencimento em '+formatDate(bill.due)].filter(Boolean).join(' · ')));
  }
  pane.append(table(['Data','Descrição','Parcela','Categoria','Valor'],period.rows.map(t => [
    t.projected ? 'Prevista' : t.unlisted ? 'Desde '+formatDate(t.date) : formatDate(t.date),t.description,t.installment ? t.installment+'/'+t.installments : '—',categoryName(t.category),cardAmount(t)
  ]),'Nenhum lançamento vinculado a esta fatura.'));
  if (period.rows.some(t => t.unlisted)) {
    pane.append(tag('p','O saldo do cartão informado pela instituição tem '+money(card.unlisted.amount)+' a mais do que as compras listadas. '+
      'Em geral é uma compra parcelada, que só aparece quando a primeira parcela é lançada. O valor fica nesta fatura até a instituição detalhar a compra.'));
  }
}
const weekdayNames = ['domingo','segunda-feira','terça-feira','quarta-feira','quinta-feira','sexta-feira','sábado'];
function recurrence(v) {
  const start = new Date(v.start_date+'T12:00:00Z');
  if (v.frequency === 'once') return 'Uso único';
  if (v.frequency === 'daily') return v.weekdays ? 'Diário, em dias úteis' : 'Diário';
  if (v.frequency === 'weekly') return 'Semanal, '+(start.getUTCDay() % 6 ? 'toda ' : 'todo ')+weekdayNames[start.getUTCDay()];
  return 'Mensal, todo dia '+start.getUTCDate();
}
function voucherPeriod(v) {
  if (v.frequency === 'once') return 'Crédito em '+formatDate(v.start_date);
  if (!v.end_date) return 'Desde '+formatDate(v.start_date);
  const ended = v.end_date < new Date().toLocaleDateString('en-CA');
  return formatDate(v.start_date)+' a '+formatDate(v.end_date)+(ended ? ' · encerrado' : '');
}
function vouchers() {
  const list = data.vouchers.filter(v => v.currency === currency.value);
  const credits = periodRows().filter(t => t.account.startsWith('voucher-') && t.amount < 0);
  const month = metrics([['Creditado e gasto no mês',-sum(credits,t => t.amount),'purchase-metric'],['Créditos no mês',null]]);
  // A segunda métrica é uma contagem, não um valor em dinheiro.
  month.children[1].querySelector('strong').textContent = String(credits.length);
  $('#voucher-month').replaceChildren(month);
  const names = new Map(list.map(v => ['voucher-'+v.id,v.name]));
  $('#voucher-credits').replaceChildren(table(['Data','Vale','Categoria','Valor'],credits.map(t =>
    [formatDate(t.date),names.get(t.account) ?? t.description,categoryName(t.category),cardAmount(t)]),'Nenhum crédito de vale neste mês.'));
  $('#voucher-list').replaceChildren(table(['Vale','Valor','Recorrência','Categoria','Período','Ações'],list.map(v => {
    const actions = tag('div'), edit = tag('button','Editar'), remove = tag('button','Excluir'); remove.className = 'danger';
    actions.className = 'rule-actions';
    edit.onclick = () => editVoucher(v);
    remove.onclick = () => {
      if (confirm('Excluir o vale '+v.name+'? Os créditos já lançados por ele também saem do histórico. Para manter o histórico, edite o vale e informe o último crédito.'))
        save('/vouchers/remove',{id:v.id});
    };
    actions.append(edit,remove);
    return [v.name,money(v.amount),recurrence(v),categoryName(v.category),voucherPeriod(v),actions];
  }),'Nenhum vale cadastrado nesta moeda.'));
}
function editVoucher(voucher) {
  const dialog = $('#voucher-editor'), form = $('#voucher-form'), field = name => form.elements.namedItem(name);
  form.reset();
  $('#voucher-error').textContent = '';
  $('#voucher-heading').textContent = voucher ? 'Editar vale' : 'Adicionar vale';
  choices(field('category'),[['','Selecione'],...data.categories.filter(c => !c.internal).map(c => [c.id,c.name])]);
  field('name').value = voucher?.name ?? '';
  field('amount').value = voucher ? (voucher.amount/100).toFixed(2) : '';
  field('category').value = voucher?.category ?? '';
  field('frequency').value = voucher?.frequency ?? 'monthly';
  field('weekdays').checked = Boolean(voucher?.weekdays);
  field('start').value = voucher?.start_date ?? new Date().toLocaleDateString('en-CA');
  field('end').value = voucher?.end_date ?? '';
  const update = () => {
    const frequency = field('frequency').value;
    $('#voucher-weekdays').hidden = frequency !== 'daily';
    $('#voucher-end').hidden = frequency === 'once';
    $('#voucher-start-label').textContent = frequency === 'once' ? 'Data do crédito' : 'Primeiro crédito';
  };
  field('frequency').onchange = field('start').onchange = update;
  update();
  $('#voucher-cancel').onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    const frequency = field('frequency').value;
    try {
      await request('vouchers',{id:voucher?.id,name:field('name').value,amount:Math.round(Number(field('amount').value)*100),currency:voucher?.currency ?? currency.value,
        category:Number(field('category').value) || null,frequency,start:field('start').value,
        end:frequency === 'once' ? null : field('end').value || null,weekdays:field('weekdays').checked});
      dialog.close(); await refresh(); notify('Vale salvo.');
    } catch (error) { $('#voucher-error').textContent = error.message; notify(error.message); }
  };
  dialog.showModal();
}
// Metas: economia, com aportes registrados, e limites de gasto do mês (pela data da compra).
const todayIso = () => new Date().toLocaleDateString('en-CA');
const monthLabel = value => value.split('-').reverse().join('/');
const monthsBetween = (from, to) => {
  const [fy,fm] = from.split('-').map(Number), [ty,tm] = to.split('-').map(Number);
  return (ty-fy)*12+tm-fm;
};
const percent = (value, total) => total > 0 ? Math.floor(value/total*100)+'%' : '—';
function goalProgress(value, target, tone) {
  const bar = tag('progress');
  bar.max = Math.max(target,1);
  bar.value = Math.max(0,Math.min(value,target));
  if (tone) bar.className = tone;
  return bar;
}
function goalActions(...buttons) {
  const box = tag('div');
  box.className = 'rule-actions';
  for (const [text,action,tone] of buttons) {
    const button = tag('button',text);
    button.type = 'button';
    button.className = tone || 'secondary';
    button.onclick = action;
    box.append(button);
  }
  return box;
}
function savingCard(goal, today) {
  const card = tag('article'), remaining = goal.amount-goal.saved;
  card.className = 'goal-card'+(remaining <= 0 ? ' done' : '');
  const head = tag('div');
  head.className = 'goal-head';
  head.append(tag('h3',goal.name),tag('span',percent(goal.saved,goal.amount)));
  const total = tag('p');
  total.className = 'goal-total';
  total.append(tag('strong',money(goal.saved)),' de '+money(goal.amount));
  card.append(head,goalProgress(goal.saved,goal.amount),total);
  const notes = [];
  if (remaining <= 0) notes.push(['Meta alcançada.','ok']);
  else {
    notes.push(['Faltam '+money(remaining)+'.']);
    if (goal.deadline && goal.deadline < today) notes.push(['O prazo terminou em '+formatDate(goal.deadline)+'.','warn']);
    else if (goal.deadline) {
      // Conta o mês atual quando ainda dá para guardar nele antes do dia do prazo.
      const count = Math.max(1,monthsBetween(today.slice(0,7),goal.deadline.slice(0,7))+Number(goal.deadline.slice(8) >= today.slice(8)));
      notes.push(['Guarde '+money(Math.ceil(remaining/count))+' por mês até '+formatDate(goal.deadline)+' ('+count+(count > 1 ? ' meses' : ' mês')+').']);
    }
    // Ritmo dos últimos três meses: a média dos aportes, menos as retiradas.
    const since = shift(today,-3);
    const recent = goal.deposits.filter(d => d.date > since && d.date <= today).reduce((total,d) => total+d.amount,0);
    if (recent > 0) {
      const pace = Math.round(recent/3), months = Math.ceil(remaining/pace);
      const reach = shift(today,months).slice(0,7);
      const late = goal.deadline && reach > goal.deadline.slice(0,7);
      notes.push(['No ritmo dos últimos 3 meses ('+money(pace)+' por mês), você chega lá em '+monthLabel(reach)+(late ? ', depois do prazo.' : '.'),late ? 'warn' : '']);
    }
  }
  for (const [text,tone] of notes) {
    const line = tag('p',text);
    line.className = 'goal-note'+(tone ? ' '+tone : '');
    card.append(line);
  }
  card.append(goalActions(
    ['Aportar',() => editDeposit(goal,'in'),'primary'],
    ...(goal.saved > 0 ? [['Retirar',() => editDeposit(goal,'out')]] : []),
    ['Editar',() => editGoal('save',goal)],
    ['Excluir',() => { if (confirm('Excluir a meta '+goal.name+' e os aportes registrados nela? O dinheiro nas suas contas não muda.')) save('/goals/remove',{id:goal.id}); },'danger'],
  ));
  if (goal.deposits.length) {
    const details = tag('details'), summary = tag('summary','Movimentações ('+goal.deposits.length+')');
    details.append(summary,table(['Data','Descrição','Valor','Ações'],goal.deposits.map(d => {
      const remove = tag('button','Excluir');
      remove.type = 'button';
      remove.className = 'danger';
      remove.onclick = () => { if (confirm('Excluir esta movimentação da meta?')) save('/goals/deposit/remove',{id:d.id}); };
      return [formatDate(d.date),d.description,cardAmount({amount:d.amount}),remove];
    }),''));
    card.append(details);
  }
  return card;
}
function limitCard(goal, current, period, today) {
  const spent = goal.category == null ? current.total : current.byCategory.get(goal.category) ?? 0;
  const ratio = spent/goal.amount, remaining = goal.amount-spent;
  const tone = ratio >= 1 ? 'over' : ratio >= 0.8 ? 'near' : '';
  const card = tag('article');
  card.className = 'goal-card limit'+(tone ? ' '+tone : '');
  const head = tag('div');
  head.className = 'goal-head';
  head.append(tag('h3',goal.name),tag('span',percent(spent,goal.amount)));
  const scope = goal.category == null ? tag('span','Todas as despesas') : categoryLabel(goal.category);
  scope.classList.add('goal-scope');
  // O nome já diz a categoria na maioria dos limites; o rótulo só aparece quando acrescenta algo.
  scope.hidden = goal.category != null && categoryName(goal.category).toLocaleLowerCase('pt-BR') === goal.name.trim().toLocaleLowerCase('pt-BR');
  const total = tag('p');
  total.className = 'goal-total';
  total.append(tag('strong',money(spent)),' de '+money(goal.amount));
  card.append(head,scope,goalProgress(spent,goal.amount,tone),total);
  const notes = [];
  if (ratio >= 1) notes.push([remaining ? 'Passou '+money(-remaining)+' do limite.' : 'Chegou ao limite.','error']);
  else notes.push([(tone ? 'Atenção: já usou '+percent(spent,goal.amount)+'. ' : '')+'Restam '+money(remaining)+'.',tone ? 'warn' : '']);
  // No mês atual, projeta o fim do mês pelo ritmo até hoje e mostra quanto ainda cabe por dia.
  if (period === today.slice(0,7) && ratio < 1) {
    const day = Number(today.slice(8)), length = new Date(Date.UTC(...period.split('-').map(Number),0)).getUTCDate();
    const projected = Math.round(spent/day*length);
    if (projected > goal.amount) notes.push(['No ritmo atual, o mês termina em '+money(projected)+', acima do limite.','warn']);
    notes.push(['Cabem '+money(Math.floor(remaining/(length-day+1)))+' por dia até o fim do mês.']);
  }
  for (const [text,tone] of notes) {
    const line = tag('p',text);
    line.className = 'goal-note'+(tone ? ' '+tone : '');
    card.append(line);
  }
  card.append(goalActions(
    ['Editar',() => editGoal('limit',goal)],
    ['Excluir',() => { if (confirm('Excluir o limite '+goal.name+'?')) save('/goals/remove',{id:goal.id}); },'danger'],
  ));
  return card;
}
function goals() {
  const today = todayIso(), period = month.value || today.slice(0,7);
  const list = data.goals.filter(g => g.currency === currency.value);
  const savings = list.filter(g => g.kind === 'save'), limits = list.filter(g => g.kind === 'limit');
  $('#saving-goals').replaceChildren(...savings.length ? savings.map(g => savingCard(g,today)) : [tag('p','Nenhuma meta de economia nesta moeda.')]);
  $('#limit-title').textContent = 'Limites de gasto · '+monthLabel(period);
  const current = spending(data,period,currency.value,today);
  $('#limit-goals').replaceChildren(...limits.length ? limits.map(g => limitCard(g,current,period,today)) : [tag('p','Nenhum limite de gasto nesta moeda.')]);
}
function editGoal(kind, goal) {
  const dialog = $('#goal-editor'), form = $('#goal-form'), field = name => form.elements.namedItem(name);
  form.reset();
  $('#goal-error').textContent = '';
  const limit = kind === 'limit';
  $('#goal-heading').textContent = (goal ? 'Editar ' : 'Novo ')+(limit ? 'limite de gasto' : 'meta de economia').replace(/^Novo meta/,'Nova meta');
  $('#goal-amount-label').textContent = limit ? 'Limite por mês' : 'Quanto quer juntar';
  $('#goal-category').hidden = !limit;
  $('#goal-deadline').hidden = limit;
  field('name').placeholder = limit ? 'Alimentação' : 'Reserva de emergência';
  choices(field('category'),[['','Todas as despesas'],...data.categories.filter(c => !c.internal).map(c => [c.id,c.name])]);
  field('name').value = goal?.name ?? '';
  field('amount').value = goal ? (goal.amount/100).toFixed(2) : '';
  field('category').value = goal?.category ?? '';
  field('deadline').value = goal?.deadline ?? '';
  // Sem nome digitado, o limite leva o nome da categoria escolhida.
  field('category').onchange = () => {
    if (!field('name').value.trim() || field('name').dataset.auto === 'true') {
      field('name').value = field('category').selectedOptions[0].textContent;
      field('name').dataset.auto = 'true';
    }
  };
  field('name').oninput = () => { field('name').dataset.auto = 'false'; };
  $('#goal-cancel').onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    try {
      await request('goals',{id:goal?.id,kind,name:field('name').value,amount:Math.round(Number(field('amount').value)*100),
        currency:goal?.currency ?? currency.value,category:limit ? Number(field('category').value) || null : null,
        deadline:limit ? null : field('deadline').value || null});
      dialog.close(); await refresh(); notify(limit ? 'Limite salvo.' : 'Meta salva.');
    } catch (error) { $('#goal-error').textContent = error.message; notify(error.message); }
  };
  dialog.showModal();
}
function editDeposit(goal, direction) {
  const dialog = $('#deposit-editor'), form = $('#deposit-form'), field = name => form.elements.namedItem(name);
  form.reset();
  $('#deposit-error').textContent = '';
  $('#deposit-heading').textContent = goal.name;
  field('direction').value = direction;
  field('date').value = todayIso();
  let id;
  form.oninput = () => { id = null; };
  $('#deposit-cancel').onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    const value = Math.round(Number(field('amount').value)*100);
    const submit = form.querySelector('button:not([type])');
    submit.disabled = true;
    try {
      id ||= 'goal-'+crypto.randomUUID();
      await request('goals/deposit',{id,goal:goal.id,date:field('date').value,amount:field('direction').value === 'out' ? -value : value,
        description:field('description').value.trim()});
      dialog.close(); await refresh(); notify(field('direction').value === 'out' ? 'Retirada registrada.' : 'Aporte registrado.');
    } catch (error) { $('#deposit-error').textContent = error.message; notify(error.message); }
    finally { submit.disabled = false; }
  };
  dialog.showModal();
}

// Previsão: simula uma compra no cartão, sem registrar nada.
function forecastLine(text, tone) {
  const line = tag('p',text);
  if (tone) line.className = tone;
  return line;
}
function forecast() {
  const form = $('#forecast-form'), result = $('#forecast-result'), field = name => form.elements.namedItem(name);
  const cards = data.accounts.filter(a => a.type === 'CREDIT' && a.currency === currency.value);
  choices(field('card'),cards.map(a => [a.id,accountLabel(a)]));
  form.hidden = !cards.length;
  if (!cards.length) return result.replaceChildren(tag('p','Nenhum cartão de crédito sincronizado nesta moeda. Conecte um cartão em Conexões para simular compras.'));
  const card = cards.find(a => a.id === field('card').value) || cards[0];
  const today = todayIso(), date = field('date').value || today;
  const amount = Math.round(Number(field('amount').value)*100);
  const count = Number(field('installments').value) || 1;
  const rate = Math.max(0,Number(String(field('rate').value).replace(',','.')) || 0)/100;
  const available = availableLimit(card);
  const out = [];
  // Ciclo do cartão: quando fecha a fatura e a partir de quando a compra vai para a seguinte.
  const {cycle,dates,known} = cardCycle(data,card);
  const box = tag('div');
  box.className = 'forecast-cycle panel';
  box.append(tag('h2','Ciclo do cartão'));
  if (known) {
    const bill = cycle(today), {closingDate,dueDate} = dates(bill), next = dates(shift(bill+'-01',1).slice(0,7));
    box.append(forecastLine('A fatura de '+monthLabel(bill)+' fecha em '+formatDate(closingDate)+' e vence em '+formatDate(dueDate)+'.'),
      forecastLine('Compras a partir de '+formatDate(addDays(closingDate,1))+' entram na fatura seguinte, com vencimento em '+formatDate(next.dueDate)+'. É o melhor dia para comprar: a primeira parcela só é paga cerca de '+Math.round((Date.parse(next.dueDate)-Date.parse(addDays(closingDate,1)))/86400000)+' dias depois.'));
  } else box.append(forecastLine('A instituição ainda não informou o fechamento deste cartão. A simulação considera a primeira parcela no mês seguinte ao da compra.','warn'));
  if (available != null) box.append(forecastLine('Limite disponível hoje: '+money(available)+(card.limit != null ? ' de '+money(card.limit) : '')+'.'));
  out.push(box);
  if (amount > 0) {
    const purchase = {amount,installments:count,rate,date};
    const simulation = simulate(data,card,purchase,today);
    const advice = [];
    const grid = metrics([
      [count > 1 ? count+' parcelas de' : 'Parcela única',simulation.plan.at(-1)],
      [simulation.interest ? 'Total com juros' : 'Total da compra',simulation.total],
      ['Limite disponível depois da compra',available == null ? null : available-simulation.total,available != null && available < simulation.total ? 'result-negative' : null],
    ]);
    if (simulation.plan[0] !== simulation.plan.at(-1)) grid.children[0].append(tag('small','a primeira de '+money(simulation.plan[0])));
    if (simulation.interest) grid.children[1].append(tag('small',money(simulation.interest)+' de juros'));
    out.push(grid);
    if (available != null && available < simulation.total) advice.push(forecastLine('A compra passa o limite disponível hoje em '+money(simulation.total-available)+'. O limite volta conforme as faturas são pagas.','error'));
    if (simulation.firstDue) advice.push(forecastLine('Comprando em '+formatDate(date)+', a compra entra na fatura de '+monthLabel(simulation.months[0])+' e a primeira parcela vence em '+formatDate(simulation.firstDue)+', '+simulation.days+' dias depois.'));
    // Melhor momento: comparar a data escolhida com o dia seguinte aos próximos fechamentos.
    const moment = bestMoment(data,card,purchase,today);
    if (moment) {
      const {best,later,candidates} = moment;
      if (best.chosen) advice.push(forecastLine('Boa escolha: '+formatDate(best.date)+' já é logo depois do fechamento, e você tem o prazo máximo para pagar.','ok'));
      else {
        const lower = best.peak <= candidates[0].peak*0.9 ? ', e a maior fatura do período cai de '+money(candidates[0].peak)+' para '+money(best.peak) : '';
        advice.push(forecastLine('Se puder esperar até '+formatDate(best.date)+', a compra vai para a fatura de '+monthLabel(best.firstMonth)+' e você ganha '+(best.days-candidates[0].days)+' dias para pagar a primeira parcela'+lower+'.','ok'));
      }
      if (later) advice.push(forecastLine('Comprando em '+formatDate(later.date)+', a maior fatura do período cai de '+money(best.peak)+' para '+money(later.peak)+', porque parcelas atuais terminam antes.','ok'));
      const compare = tag('div');
      compare.className = 'panel';
      compare.append(tag('h2','Quando comprar'),table(['Data da compra','Primeira fatura','1ª parcela vence','Prazo','Maior fatura'],candidates.map(c => {
        const when = tag('span',formatDate(c.date)+(c.chosen ? ' · escolhida' : ''));
        if (c === best) { when.append(' '); const badge = tag('b','melhor dia'); badge.className = 'forecast-badge'; when.append(badge); }
        return [when,monthLabel(c.firstMonth),c.firstDue ? formatDate(c.firstDue) : '—',c.days != null ? c.days+' dias' : '—',money(c.peak)];
      }),''));
      out.push(...advice,compare);
    } else out.push(...advice);
    // Renda média dos últimos 3 meses fechados, para mostrar quanto de cada fatura ela compromete.
    const income = [1,2,3].map(n => summarize(data,shift(today.slice(0,7)+'-01',-n).slice(0,7),currency.value,today).income);
    const average = Math.round(income.reduce((a,b) => a+b,0)/3);
    const bills = tag('div');
    bills.className = 'panel';
    const headers = ['Fatura','Vencimento','Já prevista','Esta compra','Total',...average > 0 ? ['Da renda média'] : []];
    bills.append(tag('h2','Como ficam as faturas'),table(headers,simulation.rows.map(row => {
      const share = tag('span',percent(row.total,average));
      if (average > 0 && row.total > average*0.5) share.className = 'purchase-amount';
      const extra = tag('span',row.purchase ? money(row.purchase)+' · '+row.installment+'/'+simulation.plan.length : '—');
      return [monthLabel(row.month),row.dueDate ? formatDate(row.dueDate) : '—',money(row.before),extra,tag('strong',money(row.total)),...average > 0 ? [share] : []];
    }),''));
    bills.append(tag('small','“Já prevista” soma as compras e parcelas que a Moneta já conhece em cada fatura.'+(average > 0 ? ' A renda média considera as receitas dos últimos 3 meses ('+money(average)+').' : '')));
    out.push(bills);
  } else out.push(tag('p','Informe o valor da compra para ver as parcelas e como ficam as faturas.'));
  result.replaceChildren(...out);
}
// Editor de condições usado na página Regras e no modal da transação. Com inherit ('CPF' ou 'CNPJ'),
// a condição de CPF ou CNPJ do destinatário usa o da transação aberta, preenchido pelo servidor.
function conditionEditor(root, conditions, inherit) {
  const receiver = inherit === undefined ? [['receiver_document','CPF ou CNPJ do destinatário']]
    : inherit ? [['receiver_document',inherit+' do destinatário desta transação']] : [];
  const fields = [['description','Descrição'],...receiver,['amount','Valor'],['date','Data'],['status','Situação'],['type','Tipo'],['payee_id','Favorecido importado']];
  const operators = [['contains','contém'],['not_contains','não contém'],['starts_with','começa com'],['ends_with','termina com'],['equals','igual a'],['not_equals','diferente de'],['regex','corresponde à expressão'],['lt','menor que'],['lte','menor ou igual a'],['gt','maior que'],['gte','maior ou igual a']];
  function button(title,action,className = 'secondary') {
    const control = tag('button',title);
    control.type = 'button';
    control.className = className;
    control.onclick = action;
    return control;
  }
  function renderGroup(container, nodes) {
    container.replaceChildren();
    for (const node of nodes) {
      const row = tag('fieldset');
      const remove = button('Remover condição',() => {
        nodes.splice(nodes.indexOf(node),1);
        row.remove();
      },'danger remove-condition');
      if (Array.isArray(node.conditions)) {
        const mode = tag('select'), inner = tag('div');
        choices(mode,[['and','Todas (E)'],['or','Qualquer (OU)']]);
        mode.value = node.op;
        mode.setAttribute('aria-label','Combinação do grupo');
        mode.onchange = () => { node.op = mode.value; };
        row.append(tag('legend','Grupo de condições'),mode,inner,remove);
        renderGroup(inner,node.conditions);
      } else {
        const key = tag('select'), op = tag('select'), value = tag('input');
        choices(key,fields.some(([id]) => id === node.field) ? fields : [...fields,[node.field,node.field]]);
        key.value = node.field;
        key.setAttribute('aria-label','Campo da condição');
        op.setAttribute('aria-label','Operador');
        value.setAttribute('aria-label','Valor da condição');
        value.value = node.value ?? '';
        // No modal da transação, o CPF ou CNPJ não é digitado: vem da transação, pelo servidor.
        function updateValue() {
          const inherited = Boolean(inherit) && node.field === 'receiver_document';
          if (inherited) { node.fromTransaction = true; node.value = ''; value.value = 'o '+inherit+' desta transação'; }
          else if (node.fromTransaction) { delete node.fromTransaction; value.value = node.value = ''; }
          value.disabled = inherited;
          value.required = !inherited;
        }
        function updateOperators() {
          const options = node.field === 'receiver_document' ? operators.filter(([id]) => id === 'equals') : operators;
          choices(op,options);
          if (!options.some(([id]) => id === node.op)) node.op = options[0][0];
          op.value = node.op;
        }
        updateOperators();
        updateValue();
        key.onchange = () => { node.field = key.value; updateOperators(); updateValue(); };
        op.onchange = () => { node.op = op.value; };
        value.oninput = () => { node.value = value.value; };
        row.append(tag('legend','Condição'),key,op,value,remove);
      }
      container.append(row);
    }
    container.append(button('Adicionar condição',() => {
      nodes.push({field:'description',op:'contains',value:''});
      renderGroup(container,nodes);
    }),button('Adicionar grupo',() => {
      nodes.push({op:'or',conditions:[{field:'description',op:'contains',value:''}]});
      renderGroup(container,nodes);
    }));
  }
  renderGroup(root,conditions);
}
// Uma regra nova vale para as transações que chegarem. Se ela mudaria a categoria de transações já
// existentes, mostra quais são e deixa a pessoa aplicá-la a elas também.
function offerHistory(created) {
  if (!Number.isSafeInteger(created?.id) || !created.changes?.length) return;
  const dialog = $('#rule-history'), apply = $('#rule-history-apply'), count = created.changes.length;
  const accounts = new Map(data.accounts.map(a => [a.id,accountLabel(a)]));
  const value = t => hiddenAmounts ? '••••' : (t.amount/100).toLocaleString('pt-BR',{style:'currency',currency:t.currency || currency.value});
  $('#rule-history-summary').textContent = count > 1 ? `A regra mudaria a categoria de ${count} transações que já existem:` :
    'A regra mudaria a categoria de 1 transação que já existe:';
  $('#rule-history-preview').replaceChildren(table(['Data','Descrição','Conta','Valor','Categoria atual','Nova categoria'],
    created.changes.map(t => [formatDate(t.date),t.description,accounts.get(t.account) || '—',value(t),categoryLabel(t.from),categoryLabel(t.to)]),''));
  apply.textContent = count > 1 ? `Aplicar às ${count} transações` : 'Aplicar à transação';
  apply.disabled = false;
  $('#rule-history-skip').onclick = () => dialog.close();
  apply.onclick = async () => {
    apply.disabled = true;
    try {
      await request('rules/history',{id:created.id});
      dialog.close();
      await refresh();
      notify(count > 1 ? `Regra aplicada a ${count} transações do histórico.` : 'Regra aplicada a 1 transação do histórico.');
    } catch (error) { $('#rule-history-summary').textContent = error.message; apply.disabled = false; }
  };
  dialog.showModal();
}
function editRule(rule = {}) {
  const dialog = $('#rule-editor'), form = $('#edit-rule-form');
  const field = name => form.elements.namedItem(name);
  const editing = rule.id != null || rule.key != null;
  $('#rule-heading').textContent = editing ? 'Editar regra' : 'Criar regra';
  form.reset();
  field('title').value = rule.name || '';
  choices(field('category'),data.categories.map(c => [c.id,c.name]));
  field('category').value = rule.category ?? '';
  // Regras do catálogo guardam números maiores; o editor mostra o nível de 1 a 10.
  field('priority').value = String(rule.key != null ? rule.level : rule.priority ?? 5);
  field('mode').value = rule.mode || 'and';
  field('active').checked = rule.active ?? true;
  const root = $('#edit-conditions');
  root.replaceChildren();
  const conditions = structuredClone(rule.conditions || [{field:'description',op:'contains',value:rule.term || ''}]);
  conditionEditor(root,conditions);
  $('#edit-error').textContent = '';
  $('#edit-cancel').onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    const submit = form.querySelector('[type=submit]');
    submit.disabled = true;
    try {
      const created = await request(editing ? 'rules/edit' : 'rules',{key:rule.key,id:rule.id,name:field('title').value,
        active:field('active').checked,mode:field('mode').value,priority:Number(field('priority').value),
        conditions,category:Number(field('category').value)});
      dialog.close(); await refresh(); notify('Regra salva.');
      if (!editing) offerHistory(created);
    } catch (error) { $('#edit-error').textContent = error.message; }
    finally { submit.disabled = false; }
  };
  dialog.showModal();
}
function editCategory(category) {
  const dialog = $('#category-editor'), form = $('#edit-category-form');
  const {name,color,internal} = form.elements;
  name.value = category.name;
  color.value = category.color;
  internal.checked = Boolean(category.internal);
  $('#cancel-category').onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    try {
      await request('categories/edit',{id:category.id,name:name.value,color:color.value,internal:internal.checked});
      dialog.close(); await refresh(); notify('Categoria salva.');
    } catch (error) { notify(error.message); }
  };
  dialog.showModal();
}
const mine = 'Criada por mim';
// Gera regras no mesmo formato aceito pela importação, na ordem em que a Moneta as avalia.
function exportRules(origin) {
  const target = id => data.categories.find(c => c.id === id)?.name;
  const action = id => target(id) ? [{op:'set_category',value:target(id)}] : [];
  // As regras criadas na Moneta vencem o catálogo; uma prioridade menor preserva isso em outra instalação.
  const first = Math.min(0,...data.catalogRules.map(r => r.priority)) - 1;
  // Abaixo de todo o catálogo, na ordem das prioridades de 1 a 10.
  const own = origin === 'moneta' ? [] : data.rules.map(r => ({name:r.name || r.term,priority:first-10+r.priority,is_active:r.active !== false,
    conditions_op:r.mode || 'and',conditions:r.conditions || [{field:'description',op:'contains',value:r.term}],actions:action(r.category)}));
  const catalog = data.catalogRules.filter(r => !origin || (origin === 'mine') === Boolean(r.imported))
    .map(r => ({name:r.name,priority:r.priority,is_active:r.active,conditions_op:r.mode,conditions:r.conditions,actions:action(r.category)}));
  return [...own,...catalog];
}
function originCell(label, detail) {
  const cell = tag('span',label);
  if (detail) cell.append(' ',tag('small',detail));
  return cell;
}
function manage(page) {
  const render = () => manage(page);
  if (page === 'categorias') {
    const origin = $('#category-origin').value;
    const categories = data.categories.filter(c => !origin || (origin === 'mine') === Boolean(c.custom));
    $('#category-list').replaceChildren(sortableTable('categorias',[
      {title:'Categoria',sort:c => c.name,cell:c => categoryLabel(c.id)},
      {title:'Cor',sort:c => hue(c.color),cell:c => {
        const picker = tag('input');
        picker.type = 'color'; picker.value = c.color;
        picker.setAttribute('aria-label','Cor de '+c.name);
        picker.onchange = async () => {
          picker.disabled = true;
          try { await save('/categories/color',{id:c.id,color:picker.value}); }
          finally { picker.disabled = false; }
        };
        return picker;
      }},
      {title:'Origem',sort:c => c.custom ? mine : 'Moneta',cell:c => c.custom ? mine : 'Moneta'},
      {title:'Participa do fluxo mensal',sort:c => c.internal ? 'Não' : 'Sim',cell:c => c.internal ? 'Não' : 'Sim'},
      {title:'Ações',cell:c => {
        const actions = tag('div'), edit = tag('button','Editar'), remove = tag('button','Excluir'); remove.className = 'danger';
        actions.className = 'rule-actions';
        edit.onclick = () => editCategory(c);
        remove.onclick = () => {
          if (confirm('Excluir a categoria '+c.name+'? As classificações e regras locais associadas serão removidas.')) save('/categories/remove',{id:c.id});
        };
        actions.append(edit,remove);
        return actions;
      }},
    ],categories,origin ? 'Nenhuma categoria com esta origem.' : 'Nenhuma categoria.',render));
  } else {
    const normalize = value => value.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();
    const query = normalize($('#rule-search').value.trim());
    const origin = $('#rule-origin').value;
    const matches = (...values) => normalize(values.join(' ')).includes(query);
    // Regras importadas também são do usuário; só o catálogo padrão é da Moneta.
    const rules = [...data.rules.map(r => ({...r,level:r.priority,name:r.name || r.term,mine:true,status:r.active === false ? 'Desativada' : 'Ativa'})),
      ...data.catalogRules.map(r => ({...r,mine:r.imported}))].map((r,index) => ({...r,order:index+1}));
    const visible = rules.filter(r => (!origin || (origin === 'mine') === r.mine) &&
      matches(r.name,r.mine ? mine : 'Moneta',r.imported ? 'importada' : '',categoryName(r.category),r.status,r.terms ?? ''));
    $('#rule-list').replaceChildren(sortableTable('regras',[
      {title:'Ordem',sort:r => r.order,cell:r => r.order},
      {title:'Regra',sort:r => r.name,cell:r => r.name},
      {title:'Prioridade',sort:r => r.level,cell:r => r.level},
      {title:'Origem',sort:r => r.mine ? mine : 'Moneta',cell:r => r.mine ? originCell(mine,r.imported && 'importada') : 'Moneta'},
      {title:'Categoria',sort:r => categoryName(r.category),cell:r => categoryName(r.category)},
      {title:'Situação',sort:r => r.status,cell:r => r.status},
      {title:'Ações',cell:r => {
        const actions = tag('div'), edit = tag('button','Editar'), remove = tag('button','Excluir'); remove.className = 'danger';
        actions.className = 'rule-actions';
        edit.onclick = () => editRule(r);
        remove.onclick = () => {
          if (confirm('Excluir a regra '+r.name+'?')) save('/rules/remove',{id:r.id,key:r.key});
        };
        actions.append(edit,remove);
        return actions;
      }},
    ],visible,'Nenhuma regra encontrada.',render));
  }
}
export function navigate() {
  const [hash,search] = location.hash.split('?');
  const page = [...document.querySelectorAll('main > section')].find(s => '#'+s.id === hash)?.id || 'relatorio';
  for (const s of document.querySelectorAll('main > section')) s.hidden = s.id !== page;
  for (const a of document.querySelectorAll('nav a')) a.setAttribute('aria-current',a.hash === '#'+page ? 'page' : 'false');
  const current = document.querySelector('nav a[aria-current=page]');
  $('#page-title').textContent = current.dataset.title || current.lastChild.textContent;
  $('.toolbar').hidden = !['relatorio','transacoes','cartoes','previsao','vales','metas','carteira','conexoes'].includes(page);
  $('#period').hidden = ['conexoes','previsao'].includes(page) || (page === 'relatorio' && overviewTab === 'portfolio') || (page === 'transacoes' && allMonths());
  if (page === 'guia') { const query = new URLSearchParams(search || ''); showGuide($('#guide'),query.get('secao'),query.get('aba') || 'bancos'); }
  if (!data) return;
  if (page !== 'transacoes' || !search) {
    ledgerScope = ledgerLink = null;
    const synthetic = $('#filter-category option[value=invoice]');
    if (synthetic) synthetic.remove();
  }
  if (page === 'transacoes' && search && search !== ledgerLink) {
    ledgerLink = search;
    const params = new URLSearchParams(search);
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(params.get('mes'))) {
      month.value = params.get('mes');
      $('#ledger-period').value = 'month';
      $('#period').hidden = false;
    }
    ledgerScope = ['despesas','faturas','compras'].includes(params.get('origem')) ? params.get('origem') : null;
    const category = $('#filter-category');
    if (params.get('categoria') === 'invoice' && ![...category.options].some(o => o.value === 'invoice'))
      category.add(new Option('Fatura sem detalhamento','invoice'));
    category.value = params.get('categoria') || '';
    if (category.selectedIndex < 0) category.value = '';
    $('#account').value = $('#search').value = '';
    ledgerLimit = 100;
  }
  if (page === 'relatorio') {
    for (const [tab,pane] of [['monthly','report'],['spending','spending'],['portfolio','portfolio']]) {
      $('#'+pane).hidden = overviewTab !== tab;
      $('#'+tab+'-tab').setAttribute('aria-pressed',String(overviewTab === tab));
    }
    if (overviewTab === 'portfolio') showPortfolio();
    else if (overviewTab === 'spending') showSpending();
    else report();
  }
  if (page === 'carteira') {
    const id = 'wallet-'+currency.value;
    const account = data.accounts.find(a => a.id === id);
    const grid = metrics([['Saldo em dinheiro',account?.balance ?? 0]]);
    grid.append(bankBalance(data.accounts.filter(a => a.type === 'BANK' && a.currency === currency.value)));
    $('#wallet-balance').replaceChildren(grid);
    $('#wallet-list').replaceChildren(table(['Data','Descrição','Valor'],periodRows().filter(t => t.account === id)
      .map(t => [formatDate(t.date),t.description,money(t.amount)]),'Nenhuma movimentação neste mês.'));
  }
  if (page === 'cartoes') cards();
  if (page === 'vales') vouchers();
  if (page === 'metas') goals();
  if (page === 'previsao') forecast();
  if (page === 'transacoes') ledger();
  if (['categorias','regras'].includes(page)) manage(page);
}
// Total nas contas bancárias, com as maiores abaixo e a lista completa ao passar o mouse.
function bankBalance(accounts) {
  const box = tag('article'), shown = 3;
  box.className = 'bank-metric';
  const known = accounts.filter(a => a.balance != null);
  const label = accountLabel;
  const ordered = [...accounts].sort((a,b) => (b.balance ?? -Infinity)-(a.balance ?? -Infinity) || compare(label(a),label(b)));
  const list = rows => {
    const items = tag('ul');
    for (const a of rows) {
      const item = tag('li');
      item.append(tag('span',label(a)),tag('b',money(a.balance)));
      items.append(item);
    }
    return items;
  };
  box.append(tag('span','Saldo nos bancos'),tag('strong',accounts.length ? money(sum(known,a => a.balance)) : '—'));
  if (!accounts.length) {
    box.append(tag('small','Nenhuma conta bancária sincronizada nesta moeda.'));
    return box;
  }
  const preview = list(ordered.slice(0,shown));
  preview.className = 'account-breakdown';
  box.append(preview);
  if (accounts.length > shown) box.append(tag('small','e mais '+(accounts.length-shown)+' conta'+(accounts.length-shown > 1 ? 's' : '')+' · passe o mouse para ver todas'));
  const tip = tag('div'), id = 'bank-balance-detail';
  tip.id = id;
  tip.setAttribute('role','tooltip');
  tip.append(tag('p','Saldos informados pelas instituições na última sincronização'),list(ordered));
  if (known.length < accounts.length) tip.append(tag('p','O total considera apenas as contas com saldo informado.'));
  box.tabIndex = 0;
  box.setAttribute('aria-describedby',id);
  box.append(tip);
  return box;
}
async function showPortfolio() {
  const target = $('#portfolio-content');
  const pending = historyRequest ??= request('portfolio');
  try {
    const history = await pending;
    if (historyRequest === pending && !$('#relatorio').hidden && !$('#portfolio').hidden)
      renderPortfolio(history,data.transactions,currency.value,target,money);
  } catch (error) {
    if (historyRequest !== pending) return;
    historyRequest = null;
    target.textContent = error.message;
  }
}
export async function refresh() {
  data = await request('finance');
  historyRequest = null;
  const units = new Set([data.currency,'BRL','USD','EUR',...Intl.supportedValuesOf('currency'),...[...data.accounts,...data.transactions,...data.holdings].map(row => row.currency).filter(Boolean)]);
  choices(currency,[...units].sort().map(u => [u,u]));
  currency.value = data.currency;
  choices($('#account'),[['','Todas'],...data.accounts.map(a => [a.id,accountName(a)])]);
  choices($('#filter-category'),[['','Todas'],['none','Sem categoria'],...(ledgerScope && ledgerScope !== 'compras' ? [['invoice','Fatura sem detalhamento']] : []),...data.categories.map(c => [c.id,c.name])]);
  const latest = data.sources.map(s => s.updated).sort().at(-1);
  // O rodapé do menu mostra a versão do app; a data dos dados fica na dica do botão Sincronizar.
  $('#sync').title = 'Atualizar agora os dados disponíveis no MeuPluggy. '+(latest ? 'Dados de '+new Date(latest).toLocaleString('pt-BR')+'.' : 'Nenhum dado importado.');
  navigate();
}
async function save(path,body,form) {
  try {
    await request(path.slice(1),body);
    form?.reset(); await refresh(); notify('Alteração salva.');
  } catch (e) { navigate(); notify(e.message); }
}
export async function syncFinance() {
  $('#sync').disabled = true; notify('Sincronizando com a Pluggy…');
  try {await request('sync',{}); await refresh(); notify('Sincronização concluída.');}
  catch (e) {notify('Falha ao sincronizar. '+e.message);}
  finally {$('#sync').disabled = false;}
}
export function initializeFinance(api, message) {
  request = api; notify = message;
  localDateField(month,'month');
  for (const input of document.querySelectorAll('input[type=date]')) localDateField(input);
  $('#expense-scope').onchange = navigate;
  $('#monthly-tab').onclick = () => { overviewTab = 'monthly'; navigate(); };
  $('#spending-tab').onclick = () => { overviewTab = 'spending'; navigate(); };
  $('#portfolio-tab').onclick = () => { overviewTab = 'portfolio'; navigate(); };
  $('#clear-ledger-context').onclick = () => { location.hash = 'transacoes'; };
  for (const id of ['portfolio-range','portfolio-year','portfolio-from','portfolio-to']) $('#'+id).onchange = showPortfolio;
  const privacy = $('#privacy');
  function reflectPrivacy() {
    privacy.title = hiddenAmounts ? 'Mostrar valores' : 'Ocultar valores';
    privacy.setAttribute('aria-label',privacy.title);
    privacy.setAttribute('aria-pressed',String(hiddenAmounts));
  }
  reflectPrivacy();
  privacy.onclick = () => {
    hiddenAmounts = !hiddenAmounts;
    localStorage.setItem('moneta-hide-amounts', String(hiddenAmounts));
    reflectPrivacy();
    navigate();
  };
  currency.onchange = async () => {
    currency.disabled = true;
    try {
      await request('settings/currency',{currency:currency.value});
      data.currency = currency.value;
      notify('Moeda padrão salva.');
    } catch (error) { currency.value = data.currency; notify(error.message); }
    finally { currency.disabled = false; navigate(); }
  };
  setupAppearance(navigate);
  $('#sync').onclick = syncFinance;
  $('#current-month').onclick = () => {
    month.value = currentMonth();
    month.dispatchEvent(new Event('input'));
  };
  for (const button of document.querySelectorAll('[data-month-step]')) {
    button.onclick = () => {
      const [year, number] = (month.value || currentMonth()).split('-').map(Number);
      const offset = year * 12 + number - 1 + Number(button.dataset.monthStep);
      if (offset < 12 || offset >= 120000) return;
      month.value = String(Math.floor(offset / 12)).padStart(4,'0') + '-' + String(offset % 12 + 1).padStart(2,'0');
      month.dispatchEvent(new Event('input'));
    };
  }
  for (const id of ['month','account','filter-category','card','search','rule-search','rule-origin','category-origin']) {
    $('#'+id).oninput = () => {ledgerLimit=100; navigate();};
  }
  // Os recortes vindos do relatório dependem do mês; ao ver todos os meses, volta à lista completa.
  $('#ledger-period').oninput = () => {
    ledgerLimit = 100;
    if (ledgerScope && allMonths()) location.hash = 'transacoes';
    else navigate();
  };
  const dialog = $('#apply-dialog'), apply = $('#apply-rules'), confirmApply = $('#confirm-apply');
  let preview, previewTicket = 0;
  // A prévia lista o que muda; a confirmação envia a assinatura dela para aplicar exatamente isso.
  apply.onclick = async () => {
    const ticket = ++previewTicket;
    preview = null;
    confirmApply.disabled = true;
    confirmApply.textContent = 'Confirmar e aplicar';
    $('#apply-summary').textContent = 'Calculando quais lançamentos mudam de categoria…';
    $('#apply-preview').replaceChildren();
    dialog.showModal();
    try {
      const result = await request('rules/preview');
      if (ticket !== previewTicket || !dialog.open) return;
      preview = result;
      const count = result.changes.length;
      $('#apply-summary').textContent = count ? count+' de '+result.total+' lançamentos mudam de categoria:' :
        'Nenhum lançamento muda de categoria agora. Ao aplicar, mudanças futuras nas regras também passam a valer para o histórico.';
      const accounts = new Map(data.accounts.map(a => [a.id,accountLabel(a)]));
      const value = t => hiddenAmounts ? '••••' : (t.amount/100).toLocaleString('pt-BR',{style:'currency',currency:t.currency || currency.value});
      if (count) $('#apply-preview').replaceChildren(table(['Data','Descrição','Conta','Valor','Categoria atual','Nova categoria'],
        result.changes.map(t => [formatDate(t.date),t.description,accounts.get(t.account) || '—',value(t),categoryLabel(t.from),categoryLabel(t.to)]),''));
      confirmApply.textContent = count ? 'Confirmar e aplicar '+count+' alteraç'+(count > 1 ? 'ões' : 'ão') : 'Confirmar e aplicar';
      confirmApply.disabled = false;
    } catch (error) {
      if (ticket === previewTicket) $('#apply-summary').textContent = error.message;
    }
  };
  $('#cancel-apply').onclick = () => dialog.close();
  dialog.onclose = () => { previewTicket++; };
  confirmApply.onclick = async () => {
    if (!preview) return;
    const {token} = preview;
    dialog.close();
    apply.disabled = true;
    notify('Reavaliando lançamentos…');
    try {
      const { total, changed } = await request('rules/apply', {confirmed:true,token});
      await refresh();
      notify(`Histórico reavaliado. Lançamentos: ${total}. Categorias alteradas: ${changed}.`);
    } catch (error) { notify(error.message); }
    finally { apply.disabled = false; }
  };
  $('#rules-import').onsubmit = async event => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      const payload = JSON.parse(await form.elements.file.files[0].text());
      const applyExisting = form.elements.applyExisting.checked;
      await request('rules/import',{...payload,applyExisting});
      form.reset();
      await refresh();
      notify(applyExisting ? 'Regras importadas e histórico reavaliado.' : 'Regras importadas para novos lançamentos.');
    } catch (error) { notify(error instanceof SyntaxError ? 'O arquivo contém JSON inválido.' : error.message); }
  };
  $('#category-form').onsubmit = e => {
    e.preventDefault(); const form = e.currentTarget;
    save('/categories',{name:form.elements.name.value,color:form.elements.color.value,internal:form.elements.internal.checked},form);
  };
  $('#new-rule').onclick = () => editRule();
  $('#new-voucher').onclick = () => editVoucher();
  $('#new-saving').onclick = () => editGoal('save');
  $('#new-limit').onclick = () => editGoal('limit');
  const forecastForm = $('#forecast-form');
  choices(forecastForm.elements.installments,Array.from({length:24},(_,i) => [i+1,i ? (i+1)+'x' : 'À vista (1x)']));
  forecastForm.elements.date.value = new Date().toLocaleDateString('en-CA');
  forecastForm.oninput = forecastForm.onchange = () => forecast();
  forecastForm.onsubmit = event => event.preventDefault();
  $('#export-rules').onclick = () => {
    const origin = $('#rule-origin').value;
    const rules = exportRules(origin);
    if (!rules.length) return notify('Nenhuma regra com esta origem para exportar.');
    const file = new Blob([JSON.stringify({format:'moneta-categorization-rules',version:1,exported_at:new Date().toISOString(),rules},null,2)+'\n'],{type:'application/json'});
    const link = tag('a');
    link.href = URL.createObjectURL(file);
    link.download = 'moneta-regras' + (origin ? '-' + (origin === 'mine' ? 'minhas' : 'moneta') : '') + '-' + new Date().toLocaleDateString('en-CA') + '.json';
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href),0);
    notify(rules.length === 1 ? '1 regra exportada.' : rules.length + ' regras exportadas.');
  };
  const walletForm = $('#wallet-form');
  const walletDate = walletForm.elements.date;
  walletDate.value = new Date().toLocaleDateString('en-CA');
  let draftId;
  walletForm.oninput = () => { draftId = null; };
  walletForm.onsubmit = async event => {
    event.preventDefault();
    const {operation,amount,date,description} = walletForm.elements;
    const outgoing = ['remove','expense'].includes(operation.value);
    const kind = ['add','remove'].includes(operation.value) ? 'adjustment' : operation.value;
    const submit = walletForm.querySelector('button');
    submit.disabled = true;
    try {
      draftId ||= 'wallet-'+crypto.randomUUID();
      await request('wallet',{id:draftId,currency:currency.value,kind,date:date.value,
        amount:Math.round(Number(amount.value)*100)*(outgoing ? -1 : 1),
        description:description.value.trim() || operation.selectedOptions[0].textContent});
      month.value = date.value.slice(0,7);
      draftId = null; amount.value = description.value = '';
      await refresh(); notify('Movimentação registrada.');
    } catch (error) { notify(error.message); }
    finally { submit.disabled = false; }
  };
  refresh().catch(e => notify(e.message));
  setInterval(async () => {
    if (document.hidden || !data || document.querySelector('dialog[open]')) return;
    try {
      const {updated} = await request('status');
      if (updated && data.sources.every(s => s.updated < updated)) await refresh();
    } catch { /* The displayed local copy remains available while the server reconnects. */ }
  },60_000);
}
