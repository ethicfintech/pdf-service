'use strict';

/**
 * PDF of a UAE e-invoice for the Ethicfin e-invoicing portal (ASP).
 *
 * The portal reads the stored e-invoice XML and posts the values as they stand in it; nothing is
 * calculated here except the line total, which the XML of some invoices does not carry. What is
 * printed is therefore what was sent to, or received from, the other company.
 *
 * Kept apart from the accounting documents: its own templates folder (templates/einvoice), its
 * own Handlebars instance, and no downloads. A logo arrives as a data URI, never as an address.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Handlebars = require('handlebars');
const { PDFDocument } = require('pdf-lib');
const { generatePdf } = require('../services/lambdaService');

const TEMPLATES = path.join(__dirname, '..', 'templates', 'einvoice');
const ASSETS = path.join(__dirname, '..', 'assets');

const hbs = Handlebars.create();
const compiled = new Map();
let fontCss = null;

// English and Arabic side by side, as on a UAE tax invoice
const LABELS = {
  seller: ['Seller', 'البائع'],
  buyer: ['Buyer', 'المشتري'],
  trn: ['TRN', 'رقم التسجيل الضريبي'],
  license: ['License no.', 'رقم الرخصة'],
  peppol: ['Peppol ID', 'معرف بيبول'],
  number: ['Number', 'الرقم'],
  date: ['Date', 'التاريخ'],
  due: ['Due date', 'تاريخ الاستحقاق'],
  supply: ['Date of supply', 'تاريخ التوريد'],
  period: ['Period', 'الفترة'],
  order: ['Order', 'أمر الشراء'],
  reference: ['Reference', 'المرجع'],
  currency: ['Currency', 'العملة'],
  corrects: ['Corrects invoice', 'تصحيح للفاتورة'],
  description: ['Description', 'الوصف'],
  quantity: ['Quantity', 'الكمية'],
  price: ['Price', 'السعر'],
  net: ['Net', 'الصافي'],
  vat: ['VAT', 'الضريبة'],
  total: ['Total', 'الإجمالي'],
  vatSummary: ['VAT summary', 'ملخص الضريبة'],
  taxable: ['Taxable', 'الخاضع للضريبة'],
  sumOfLines: ['Sum of lines', 'مجموع البنود'],
  withoutVat: ['Total without VAT', 'الإجمالي قبل الضريبة'],
  vatAed: ['VAT in AED', 'الضريبة بالدرهم'],
  withVat: ['Total with VAT', 'الإجمالي شامل الضريبة'],
  paid: ['Already paid', 'المدفوع مسبقاً'],
  rounding: ['Rounding', 'التقريب'],
  amountDue: ['Amount due', 'المبلغ المستحق'],
  creditTotal: ['Credit total', 'إجمالي الإشعار الدائن'],
  payment: ['Payment', 'الدفع'],
  terms: ['Payment terms', 'شروط الدفع'],
  notes: ['Notes', 'ملاحظات'],
  reason: ['Reason', 'السبب'],
};

const TITLES_AR = {
  'Tax Invoice': 'فاتورة ضريبية',
  'Tax Credit Note': 'إشعار دائن ضريبي',
  'Self-billed Tax Invoice': 'فاتورة ضريبية ذاتية',
  'Self-billed Tax Credit Note': 'إشعار دائن ضريبي ذاتي',
  'Invoice': 'فاتورة',
  'Credit Note': 'إشعار دائن',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ── Formatting ─────────────────────────────────────────────

const text = (value) => (value === null || value === undefined ? '' : String(value).trim());
const isNumber = (value) => text(value) !== '' && Number.isFinite(Number(value));

function grouped(number, decimals) {
  return Number(number).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/** An amount of money: always two decimals. */
function money(value) {
  if (isNumber(value)) return grouped(value, 2);
  return text(value) === '' ? '—' : text(value);
}

/** A price or quantity keeps its decimals: 100.125 must not become 100.13. */
function exact(value, least) {
  if (!isNumber(value)) return text(value) === '' ? '—' : text(value);
  const decimals = (text(value).split('.')[1] || '').replace(/0+$/, '').length;
  return grouped(value, Math.min(Math.max(decimals, least), 6));
}

function date(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text(value));
  return m ? `${m[3]} ${MONTHS[Number(m[2]) - 1] || m[2]} ${m[1]}` : text(value);
}

function rate(value) {
  return isNumber(value) ? `${Number(value).toFixed(2).replace(/\.?0+$/, '')}%` : '';
}

function colour(value) {
  return /^#[0-9a-fA-F]{6}$/.test(text(value)) ? text(value) : '#1f2a37';
}

/** Only a picture sent along is printed; an address is never fetched from here. */
function logo(value) {
  return /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(text(value)) ? text(value) : '';
}

function party(p) {
  p = p || {};
  return {
    name: text(p.name) || '—',
    address: (Array.isArray(p.address) ? p.address : []).map(text).filter(Boolean),
    trn: text(p.trn),
    license: text(p.license),
    peppol_id: text(p.peppol_id),
    contact: (Array.isArray(p.contact) ? p.contact : []).map(text).filter(Boolean).join(' · '),
  };
}

/** The values of the portal (InvoiceDocument::read) made ready for the template. */
function viewModel(body) {
  const inv = body.invoice;
  const cur = text(inv.currency);
  const lines = Array.isArray(inv.lines) ? inv.lines : [];
  const vat = Array.isArray(inv.vat) ? inv.vat : [];
  const title = text(inv.title) || 'Invoice';
  const isCredit = title.includes('Credit');
  const lineCur = text(lines[0] && lines[0].total_in) || cur;
  const pair = (key) => ({ en: LABELS[key][0], ar: LABELS[key][1] });

  const facts = [
    [pair('number'), text(inv.number)],
    [pair('date'), date(inv.issue_date)],
    [pair('due'), date(inv.due_date)],
    [pair('supply'), date(inv.supply_date)],
    [pair('period'), (Array.isArray(inv.period) ? inv.period : []).map(date).filter(Boolean).join(' – ')],
    [pair('order'), text(inv.order)],
    [pair('reference'), text(inv.reference)],
    [pair('currency'), cur],
    [pair('corrects'), (Array.isArray(inv.corrects) ? inv.corrects : [])
      .map((c) => text(c.number) + (text(c.date) !== '' ? ` (${date(c.date)})` : '')).filter(Boolean).join(', ')],
  ].filter(([, value]) => value !== '').map(([label, value]) => ({ label, value }));

  const totals = [{ label: pair('sumOfLines'), value: money(inv.net) }];
  (Array.isArray(inv.adjustments) ? inv.adjustments : []).forEach((a) => {
    totals.push({ label: { en: text(a.label), ar: '' }, value: money(a.amount) });
  });
  totals.push({ label: pair('withoutVat'), value: money(inv.without_vat) });
  totals.push({ label: pair('vat'), value: money(inv.vat_total) });
  if (text(inv.vat_total_aed) !== '') totals.push({ label: pair('vatAed'), value: money(inv.vat_total_aed) });
  totals.push({ label: pair('withVat'), value: money(inv.with_vat) });
  if (Number(inv.prepaid)) totals.push({ label: pair('paid'), value: money(-Number(inv.prepaid)) });
  if (Number(inv.rounding)) totals.push({ label: pair('rounding'), value: money(inv.rounding) });

  return {
    L: Object.fromEntries(Object.keys(LABELS).map((key) => [key, pair(key)])),
    brand: colour(body.brand_color),
    logo: logo(body.logo),
    font_css: fonts(),
    title,
    title_ar: TITLES_AR[title] || '',
    number: text(inv.number),
    uuid: text(inv.uuid),
    currency: cur,
    line_currency: lineCur,
    seller: party(inv.supplier),
    buyer: party(inv.buyer),
    facts,
    lines: lines.map((line) => {
      const sameCurrency = text(line.total_in) === '' || text(line.total_in) === cur;
      // Portal invoices carry the line total without the VAT, so it is added up from the amounts beside it
      const total = sameCurrency && isNumber(line.net) && (text(line.vat_amount) !== '' || text(line.total) !== '')
        ? Number(line.net) + Number(line.vat_amount || 0)
        : line.total;
      const code = text(line.vat_code);
      return {
        id: text(line.id),
        name: text(line.name),
        description: text(line.description),
        quantity: exact(line.quantity, 0),
        unit: text(line.unit),
        price: exact(line.price, 2),
        per: isNumber(line.per) && Number(line.per) !== 1 ? exact(line.per, 0) : '',
        net: money(line.net),
        vat_amount: money(line.vat_amount),
        vat_note: [(code === 'S' || code === 'AE') ? rate(line.vat_rate) : '', code !== 'S' ? text(line.vat_label) : ''].filter(Boolean).join(' '),
        total: money(total),
      };
    }),
    vat: vat.map((v) => ({
      label: text(v.label) + ((v.code === 'S' || v.code === 'AE') && rate(v.rate) ? ` ${rate(v.rate)}` : ''),
      reason: text(v.reason),
      taxable: money(v.taxable),
      amount: money(v.amount),
    })),
    totals,
    payable_label: isCredit ? pair('creditTotal') : pair('amountDue'),
    payable: money(inv.payable),
    exchange_rate: text(inv.exchange_rate),
    reverse_charge: vat.some((v) => v.code === 'AE'),
    reason: text(inv.reason),
    payment: (Array.isArray(inv.payment) ? inv.payment : []).map((p) => ({
      account: text(p.account), name: text(p.name), bank: text(p.bank), reference: text(p.reference),
    })),
    terms: (Array.isArray(inv.terms) ? inv.terms : []).map(text).filter(Boolean),
    notes: (Array.isArray(inv.notes) ? inv.notes : []).map(text).filter(Boolean),
    footer_note: text(body.footer_note),
  };
}

// ── Template ───────────────────────────────────────────────

/** The Arabic font is put into the page itself: the page has no address to load files from. */
function fonts() {
  if (fontCss === null) {
    const face = (file, weight) => {
      const data = fs.readFileSync(path.join(ASSETS, file)).toString('base64');
      return `@font-face{font-family:"Plex Arabic";font-weight:${weight};src:url(data:font/ttf;base64,${data}) format("truetype");}`;
    };
    try {
      fontCss = face('IBMPlexSansArabic-Regular.ttf', 400) + face('IBMPlexSansArabic-Bold.ttf', 700);
    } catch (err) {
      console.error('einvoice: fonts not loaded:', err.message);
      fontCss = '';
    }
  }
  return new hbs.SafeString(fontCss);
}

function template(name) {
  const file = path.join(TEMPLATES, `${String(name).replace(/[^A-Za-z0-9_]/g, '')}.hbs`);
  if (process.env.NODE_ENV !== 'development' && compiled.has(file)) return compiled.get(file);
  if (!fs.existsSync(file)) return null;
  const fn = hbs.compile(fs.readFileSync(file, 'utf-8'));
  compiled.set(file, fn);
  return fn;
}

function footer(parts) {
  const left = parts.map(text).filter(Boolean).map(hbs.escapeExpression).join(' · ');
  return '<div style="width:100%;font-family:Arial,sans-serif;font-size:7px;color:#6b7280;padding:0 15mm;display:flex;justify-content:space-between;">'
    + `<span>${left}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
}

/** With EINVOICE_API_KEY set, only a caller that sends the same key is served. */
function allowed(req) {
  const expected = process.env.EINVOICE_API_KEY || '';
  if (expected === '') return process.env.NODE_ENV !== 'production';
  const given = Buffer.from(String(req.get('X-Api-Key') || ''));
  const want = Buffer.from(expected);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

/** A table of a report, as the portal sends it: the texts are ready, only the layout is made here. */
function table(t) {
  t = t || {};
  const columns = (Array.isArray(t.columns) ? t.columns : []).map((c) => ({
    title: text(c.title),
    width: isNumber(c.width) ? `${Number(c.width)}%` : 'auto',
    right: text(c.align).toLowerCase() === 'right',
  }));
  const cells = (row) => columns.map((c, i) => ({ value: text((row.cells || [])[i]), right: c.right }));
  return {
    title: text(t.title),
    columns,
    rows: (Array.isArray(t.rows) ? t.rows : []).map((row) => ({
      cells: cells(row), total: !!row.total, indent: !!row.indent, note: text(row.note),
    })),
    span: Math.max(1, columns.length - 1),
    empty: text(t.empty),
  };
}

function reportView(body) {
  const company = body.company || {};
  return {
    brand: colour(body.brand_color),
    logo: logo(body.logo),
    font_css: fonts(),
    company: { name: text(company.name) || '—', trn: text(company.trn) },
    title: text(body.title) || 'Report',
    title_ar: text(body.title_ar),
    period: text(body.period),
    intro: text(body.intro),
    tables: (Array.isArray(body.tables) ? body.tables : []).map(table),
    note: text(body.note),
    landscape: !!body.landscape,
  };
}

class EinvoiceController {
  // ── GET /api/einvoice/test ───────────────────────────────
  async test(req, res) {
    res.json({ message: 'E-invoice PDF API is working', url: req.path, timestamp: new Date().toISOString() });
  }

  // ── POST /api/einvoice/generate-pdf ──────────────────────
  async generatePdf(req, res) {
    const body = req.body || {};
    if (!body.invoice || typeof body.invoice !== 'object' || text(body.invoice.number) === '') {
      return this.refuse(req, res) || res.status(400).json({ error: 'invoice with its number is required' });
    }

    return this.send(req, res, () => {
      const view = viewModel(body);
      return {
        template: `template${parseInt(body.template_no, 10) || 1}`,
        view,
        name: `${view.title} ${view.number}`,
        author: view.seller.name,
        footer: [`${view.title} ${view.number}`, view.footer_note],
        filename: `invoice-${view.number}`,
      };
    });
  }

  // ── POST /api/einvoice/report-pdf ────────────────────────
  // VAT summary, sales register, purchase register: a heading and one or more tables
  async reportPdf(req, res) {
    const body = req.body || {};
    if (!Array.isArray(body.tables) || text(body.title) === '') {
      return this.refuse(req, res) || res.status(400).json({ error: 'title and tables are required' });
    }

    return this.send(req, res, () => {
      const view = reportView(body);
      return {
        template: 'report1',
        view,
        name: [view.title, view.period].filter(Boolean).join(' '),
        author: view.company.name,
        footer: [view.company.name, view.title, view.period],
        filename: text(body.filename) || view.title,
        landscape: view.landscape,
      };
    });
  }

  /** Answers 401 and returns true when the caller may not use this service. */
  refuse(req, res) {
    if (allowed(req)) return false;
    res.status(401).json({ error: 'Unauthorized' });
    return true;
  }

  /** Makes the PDF that `build` describes and sends it. */
  async send(req, res, build) {
    const startTime = Date.now();
    if (this.refuse(req, res)) return undefined;

    try {
      const doc = build();
      const render = template(doc.template) || template('template1');
      const html = render(doc.view);

      let pdf = await generatePdf(html, {
        format: 'A4',
        landscape: !!doc.landscape,
        printBackground: true,
        preferCSSPageSize: false,
        displayHeaderFooter: true,
        headerTemplate: '<div></div>',
        footerTemplate: footer(doc.footer),
        margin: { top: '14mm', bottom: '16mm', left: '0mm', right: '0mm' },
      });

      try {
        const file = await PDFDocument.load(pdf);
        file.setTitle(doc.name);
        file.setAuthor(doc.author);
        file.setSubject(doc.name);
        file.setCreator('Ethicfin');
        file.setProducer('Ethicfin e-Invoicing');
        pdf = Buffer.from(await file.save());
      } catch (err) {
        console.error('einvoice: PDF details not written:', err.message);
      }

      // The content is not written to the log: name and size are enough to find a request
      console.log(`einvoice: ${doc.name} → ${pdf.length} bytes in ${Date.now() - startTime}ms`);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${doc.filename.replace(/[^A-Za-z0-9\-_]/g, '_')}.pdf"`);
      res.setHeader('Cache-Control', 'no-store');
      return res.send(pdf);
    } catch (err) {
      console.error('einvoice: PDF failed:', err.message);
      return res.status(500).json({ error: 'The PDF could not be made', details: err.message });
    }
  }
}

module.exports = new EinvoiceController();
