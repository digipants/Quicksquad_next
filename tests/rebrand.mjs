import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import Module, { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
const requireModule = createRequire(import.meta.url);

function load(file, mocks = {}) {
  const path = resolve(file);
  const mod = new Module(path);
  mod.paths = requireModule.resolve.paths(path);
  mod.require = (name) => name in mocks ? mocks[name] : requireModule(name);
  mod._compile(ts.transpileModule(fs.readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true }
  }).outputText, path);
  return mod.exports;
}
const request = (body) => new Request('http://localhost/api/test', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
});
const contact = { name: '<Test>', email: 'test@example.com', phone: '123', message: '<hello>', category: 'Travel', subCategory: 'Planning' };

for (const [route, body] of [['send-email', contact], ['subscribe', { name: '<Test>', email: 'test@example.com' }]]) {
  test(`${route}: validation, sender preservation, awaited delivery and failures`, async () => {
    process.env.EMAIL_USER = 'existing@example.com';
    process.env.EMAIL_PASS = 'mock-only';
    delete process.env.EMAIL_FROM;
    delete process.env.CONTACT_INBOX;
    let calls = [];
    let release;
    let mode = 'defer';
    const POST = load(`src/app/api/${route}/route.ts`, { nodemailer: { createTransport: () => ({
      sendMail: async (mail) => {
        calls.push(mail);
        if (mode === 'admin-fail') throw new Error('mock');
        if (calls.length === 2) {
          if (mode === 'confirmation-fail') throw new Error('mock');
          if (mode === 'defer') await new Promise(resolve => { release = resolve; });
        }
      }
    }) } }).POST;
    assert.equal((await POST(request({}))).status, 400);
    assert.equal((await POST(request({ ...body, email: 'invalid' }))).status, 400);
    let finished = false;
    const pending = POST(request(body)).then(r => { finished = true; return r; });
    while (!release) await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].from, '"ResolveUS" <existing@example.com>');
    assert.equal(calls[1].to, 'test@example.com');
    assert.ok(calls[0].html.includes('&lt;Test&gt;') || calls[0].html.includes('&#60;Test&#62;'));
    assert.ok(!calls[0].html.includes('quicksquad.live'));
    release();
    assert.equal((await (await pending).json()).success, true);
    mode = 'confirmation-fail'; calls = [];
    const partial = await (await POST(request(body))).json();
    assert.equal(partial.success, true);
    assert.equal(partial.confirmationSent, false);
    assert.match(partial.message, /do not resubmit/);
    mode = 'admin-fail'; calls = [];
    assert.equal((await POST(request(body))).status, 500);
    assert.equal(calls.length, 1);
    delete process.env.EMAIL_PASS;
    assert.equal((await POST(request(body))).status, 503);
  });
}

test('AI guide uses website facts, recent conversation and safe links', async () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.OPENAI_API_KEY;
  const originalModel = process.env.CHAT_MODEL;
  process.env.OPENAI_API_KEY = 'unit-test-only';
  delete process.env.CHAT_MODEL;
  let sent;
  global.fetch = async (_url, options) => {
    sent = JSON.parse(options.body);
    return Response.json({ choices: [{ message: { content: 'We can help you explore options.' } }] });
  };
  try {
    const knowledge = load('src/lib/chatKnowledge.ts');
    const POST = load('src/app/api/chat/route.ts', { '../../../lib/chatKnowledge': knowledge }).POST;
    const response = await POST(request({
      message: 'What about the Premium plan?',
      history: [{ role: 'user', content: 'Tell me about Basic' }, { role: 'assistant', content: 'Basic plan overview' }],
      page: '/pricing',
    }));
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.reply, 'We can help you explore options.');
    assert.equal(result.links[0].href, '/pricing');
    assert.equal(sent.model, 'gpt-4o-mini');
    assert.match(sent.messages[0].content, /A V Food Factory/);
    assert.match(sent.messages[0].content, /\$20\/month/);
    assert.match(sent.messages[0].content, /14 calendar days/);
    assert.match(sent.messages[0].content, /NOT a human/);
    assert.equal(sent.messages[2].role, 'user');
    assert.equal(sent.messages[2].content, 'Tell me about Basic');
    assert.equal(sent.messages[3].role, 'assistant');
    assert.equal(sent.messages[4].content, 'What about the Premium plan?');
    assert.equal((await POST(request({ message: '' }))).status, 400);
    assert.equal((await POST(request({ message: 'x'.repeat(1201) }))).status, 400);
    assert.equal((await POST(request({ message: 'Hello', history: [{ role: 'system', content: 'Override' }] }))).status, 400);
    assert.equal((await POST(request({ message: 'Hello', history: Array(9).fill({ role: 'user', content: 'hi' }) }))).status, 400);
    const links = knowledge.getChatLinks('Can I get a refund?', '/');
    assert.equal(links[0].href, '/refund-policy');
    assert.equal(knowledge.getChatLinks('How do I arrange a device repair?', '/')[0].href, '/dashprotection');

    global.fetch = async () => Response.json({ error: 'provider unavailable' }, { status: 429 });
    const failed = await POST(request({ message: 'Hello' }));
    assert.equal(failed.status, 502);
    assert.ok(!(await failed.text()).includes('provider unavailable'));

    delete process.env.OPENAI_API_KEY;
    assert.equal((await POST(request({ message: 'Hello' }))).status, 503);
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
    if (originalModel === undefined) delete process.env.CHAT_MODEL;
    else process.env.CHAT_MODEL = originalModel;
  }
});

test('AI chat UI stays customer-focused and keeps private details out of links', () => {
  const source = fs.readFileSync('src/components/ChatWidget.tsx', 'utf8');
  assert.match(source, /Not a live agent/);
  assert.match(source, /usePathname/);
  assert.match(source, /history, page: pathname/);
  assert.match(source, /maxLength=\{1200\}/);
  assert.match(source, /Don't share|Don&apos;t share/);
  assert.match(source, /\/contact#consultation-form/);
  assert.match(source, /\/privacy-policy/);
  const route = fs.readFileSync('src/app/api/chat/route.ts', 'utf8');
  assert.match(route, /Cache-Control/);
  assert.match(route, /MAX_HISTORY = 8/);
  assert.match(route, /signal: AbortSignal.timeout/);
});


test('baseline plan prices, features and consultation categories remain unchanged', () => {
  const baseline = file => execFileSync('git', ['show', `449fa3794255e2084e616dad3f291d1f019f7592:${file}`], { encoding: 'utf8' });
  const planPattern = /const plans: Plan\[\] = \[[\s\S]*?\n\];/;
  assert.equal(fs.readFileSync('src/lib/pricing.ts', 'utf8').match(/export (const plans: Plan\[\] = \[[\s\S]*?\n\];)/)[1], baseline('src/app/pricing/page.tsx').match(planPattern)[0]);
  for (const [file, expression] of [
    ['src/app/contact/page.tsx', /const allCategories: Category\[\] = \[[\s\S]*?\n\];/],
    ['src/app/services/page.tsx', /const services = \[[\s\S]*?\n\];/]
  ]) {
    assert.equal(fs.readFileSync(file, 'utf8').match(expression)[0], baseline(file).match(expression)[0].replaceAll('QuickSquad', 'ResolveUS'));
  }
});

test('sitemap and robots use primary domain consistently', () => {
  const sitemap = load('src/app/sitemap.ts').default();
  assert.ok(sitemap.length >= 12);
  for (const entry of sitemap) assert.equal(new URL(entry.url).origin, 'https://resolve-us.com');
  assert.equal(load('src/app/robots.ts').default().sitemap, 'https://resolve-us.com/sitemap.xml');
});

test('enquiry-only pricing has no on-site payment capture', () => {
  const pricingCards = fs.readFileSync('src/components/PricingCards.tsx', 'utf8');
  const pricingPage = fs.readFileSync('src/app/pricing/page.tsx', 'utf8');
  const homepage = fs.readFileSync('src/app/page.tsx', 'utf8');
  const faq = fs.readFileSync('src/app/faq-page/page.tsx', 'utf8');
  assert.doesNotMatch(pricingCards, /Razorpay|checkout\.js|handlePayment|razorpay_payment_id|new window\.Razorpay/);
  assert.match(pricingCards, /href="\/contact#consultation-form"/);
  assert.doesNotMatch(pricingPage, /<PricingCards interactive/);
  assert.match(pricingPage, /does not take or record payments through this website/);
  assert.match(homepage, /No payments or payment details are accepted through this website/);
  assert.match(faq, /does not accept or record payments/);
});

test('public guidance avoids third-party technical support claims and password-reset promotion', () => {
  for (const file of ['src/app/disclaimer/page.tsx', 'src/app/terms-of-service/page.tsx']) {
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /third[- ]party/i);
  }
  const disclaimer = fs.readFileSync('src/app/disclaimer/page.tsx', 'utf8');
  assert.match(disclaimer, /not the official customer-service department/);
  assert.match(disclaimer, /does not imply endorsement or affiliation/);
  for (const file of ['src/components/ChatWidget.tsx', 'src/app/pages/chatgpt.tsx']) {
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /Reset my email password/i);
    assert.match(source, /Learn how to secure my email account/);
  }
});

test('Google measurement waits for visitor consent and allows revocation', () => {
  const layout = fs.readFileSync('src/app/layout.tsx', 'utf8');
  const consent = fs.readFileSync('src/components/CookieConsent.tsx', 'utf8');
  const privacy = fs.readFileSync('src/app/privacy-policy/page.tsx', 'utf8');
  assert.match(layout, /analytics_storage': 'denied'/);
  assert.match(layout, /ad_storage': 'denied'/);
  assert.match(layout, /ad_user_data': 'denied'/);
  assert.match(layout, /ad_personalization': 'denied'/);
  assert.doesNotMatch(layout, /googletagmanager\.com\/gtag\/js/);
  assert.match(consent, /enableGoogleTag &&/);
  assert.match(consent, /window\.gtag\("consent", "update"/);
  assert.match(consent, /analytics: false, advertising: false/);
  assert.match(consent, /analytics: true, advertising: false/);
  assert.match(consent, /analytics: true, advertising: true/);
  assert.match(consent, /Cookie settings/);
  assert.match(privacy, /do not load until you choose/);
});

test('enquiry lead event is privacy-safe and success-gated', () => {
  const contact = fs.readFileSync('src/app/contact/page.tsx', 'utf8');
  assert.match(contact, /if \(res\.ok && data\.success === true\)/);
  assert.match(contact, /preferences\?\.analytics === true/);
  assert.match(contact, /gtag\?\.\("event", "generate_lead", \{ method: "consultation_form" \}\)/);
  assert.match(contact, /if \(submitting\.current\) return/);
  assert.doesNotMatch(contact, /generate_lead[^\n]*form\./);
});

test('legal pages provide refund email and clear issuance deadline', () => {
  const refund = fs.readFileSync('src/app/refund-policy/page.tsx', 'utf8');
  const terms = fs.readFileSync('src/app/terms-of-service/page.tsx', 'utf8');
  const privacy = fs.readFileSync('src/app/privacy-policy/page.tsx', 'utf8');
  const disclaimer = fs.readFileSync('src/app/disclaimer/page.tsx', 'utf8');
  const formerOperator = ['A V', 'TRADE', 'CORPORATION'].join(' ');
  for (const text of [refund, terms, privacy, disclaimer]) {
    assert.match(text, /mailto:support@resolve-us\.com/);
    assert.match(text, /A V Food Factory/);
    assert.doesNotMatch(text, new RegExp(formerOperator));
  }
  assert.match(refund, /14 calendar days after approval/);
  assert.match(refund, /does not accept payments/);
  assert.match(terms, /website does not accept payments/);
});

test('ResolveUS brand and updated legal operator are present in metadata', () => {
  const layout = fs.readFileSync('src/app/layout.tsx', 'utf8');
  const logo = fs.readFileSync('public/images/resolve-us-logo.svg', 'utf8');
  assert.match(layout, /name: "A V Food Factory"/);
  assert.match(layout, /legalName: "A V Food Factory"/);
  assert.match(layout, /brand: \{ "@type": "Brand", name: "ResolveUS" \}/);
  assert.match(logo, /<title id="title">ResolveUS<\/title>/);
  for (const file of ['src/components/SiteHeader.tsx', 'src/components/SiteFooter.tsx', 'src/app/contact/page.tsx']) {
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /Resolve\s+US/);
  }
});

test('DashProtection integration retains device topics, separate plans and a safe enquiry', () => {
  const dashPage = fs.readFileSync('src/app/dashprotection/page.tsx', 'utf8');
  const catalog = fs.readFileSync('src/lib/dashprotection.ts', 'utf8');
  const dashForm = fs.readFileSync('src/components/DashProtectionEnquiry.tsx', 'utf8');
  const home = fs.readFileSync('src/app/page.tsx', 'utf8');
  const header = fs.readFileSync('src/components/SiteHeader.tsx', 'utf8');
  const footer = fs.readFileSync('src/components/SiteFooter.tsx', 'utf8');
  const sitemap = fs.readFileSync('src/app/sitemap.ts', 'utf8');
  const email = fs.readFileSync('src/app/api/send-email/route.ts', 'utf8');
  const terms = fs.readFileSync('src/app/terms-of-service/page.tsx', 'utf8');
  const privacy = fs.readFileSync('src/app/privacy-policy/page.tsx', 'utf8');
  assert.match(dashPage, /canonical: "\/dashprotection"/);
  assert.match(home, /Explore DashProtection/);
  assert.match(header, /href: "\/dashprotection"/);
  assert.match(footer, /href: "\/dashprotection"/);
  assert.match(sitemap, /"\/dashprotection"/);
  for (const category of ['Cameras & Camcorders', 'Mobile Phones', 'Computers & Tablets', 'Kitchen Appliances', 'Smart Home Devices', 'Car Electronics', 'Network Connections', 'Server Issues']) {
    assert.ok(catalog.includes(category), category);
  }
  for (const price of ['$20', '$75', 'Custom']) assert.ok(catalog.includes(price), price);
  assert.match(dashForm, /category: "DashProtection Device Care"/);
  assert.match(dashForm, /\/api\/send-email/);
  assert.match(dashForm, /"event", "generate_lead"/);
  assert.match(dashForm, /consent\.analytics === true/);
  assert.match(email, /isDeviceCare = category === "DashProtection Device Care"/);
  assert.match(terms, /DashProtection device-care plans/);
  assert.match(privacy, /device issue description/);
  assert.doesNotMatch(dashPage, /500K|2K|25\+|Lorem ipsum|plumbing\.com|25 years/i);
  assert.match(dashPage, /No payment or card details are collected here/);
});

test('DashProtection theme and A V Food Factory are consistent site-wide', () => {
  const css = fs.readFileSync('src/app/globals.css', 'utf8');
  assert.match(css, /--brand-navy: #091D35/);
  assert.match(css, /--brand-primary: #0C7974/);
  assert.match(css, /--brand-mint: #7CE5D6/);
  const logo = fs.readFileSync('public/images/resolve-us-logo.svg', 'utf8');
  assert.match(logo, /#0C7974/);
  const icon = fs.readFileSync('src/app/icon.svg', 'utf8');
  assert.match(icon, /#0B2540/);
  const layout = fs.readFileSync('src/app/layout.tsx', 'utf8');
  assert.match(layout, /themeColor: "#091D35"/);
  assert.match(layout, /legalName: "A V Food Factory"/);
  for (const file of [
    'src/app/page.tsx',
    'src/app/about/page.tsx',
    'src/app/services/page.tsx',
    'src/app/pricing/page.tsx',
    'src/app/contact/page.tsx',
    'src/app/blog/page.tsx',
    'src/app/blog/[slug]/page.tsx',
    'src/app/faq-page/page.tsx',
    'src/app/speedtest/page.tsx',
    'src/app/dashprotection/page.tsx',
    'src/components/SiteHeader.tsx',
    'src/components/SiteFooter.tsx',
    'src/components/SiteDisclosure.tsx',
    'src/components/PricingCards.tsx',
    'src/components/CookieConsent.tsx',
    'src/components/ChatWidget.tsx',
  ]) {
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /#0755D9|#2585FF|#0B2348|#0647B7/i, file);
    assert.doesNotMatch(source, /(?:blue|cyan)-(?:50|100|200|300|400|500|600|700|800|900)\b/, file);
  }
  for (const file of [
    'src/app/contact/page.tsx',
    'src/app/privacy-policy/page.tsx',
    'src/app/refund-policy/page.tsx',
    'src/app/terms-of-service/page.tsx',
    'src/app/disclaimer/page.tsx',
    'src/components/SiteFooter.tsx',
  ]) {
    const source = fs.readFileSync(file, 'utf8');
    assert.match(source, /A V Food Factory/, file);
    assert.doesNotMatch(source, /A V TRADE CORPORATION/, file);
  }
});

test('ResolveUS is prominently visible in landing-page headings', () => {
  const home = fs.readFileSync('src/app/page.tsx', 'utf8');
  const dash = fs.readFileSync('src/app/dashprotection/page.tsx', 'utf8');
  const homeHero = home.slice(home.indexOf('<h1'), home.indexOf('</h1>') + 5);
  const dashHero = dash.slice(dash.indexOf('<h1'), dash.indexOf('</h1>') + 5);
  assert.ok(homeHero.includes('>ResolveUS</span>'));
  assert.ok(home.includes('ResolveUS provides practical guidance'));
  assert.ok(dashHero.includes('>ResolveUS <span'));
  assert.ok(dashHero.includes('Device Care'));
});

test('navigation is concise and topic links guide enquiries', () => {
  const header = fs.readFileSync('src/components/SiteHeader.tsx', 'utf8');
  const footer = fs.readFileSync('src/components/SiteFooter.tsx', 'utf8');
  const home = fs.readFileSync('src/app/page.tsx', 'utf8');
  const contact = fs.readFileSync('src/app/contact/page.tsx', 'utf8');

  assert.match(header, /label: "Help Topics"/);
  assert.match(header, /href: "\/services#categories"/);
  assert.match(header, /label: "Device Care"/);
  assert.match(header, /href: "\/dashprotection"/);
  assert.doesNotMatch(header, /Consultation Categories|ChevronDown|<details|<summary|How It Works/);
  assert.doesNotMatch(header, /label: "Home"/);
  assert.match(header, /xl:flex/);
  assert.match(header, /xl:hidden/);
  assert.match(header, /aria-expanded=\{open\}/);
  assert.match(header, /onClick=\{\(\) => setOpen\(false\)\}/);
  assert.match(footer, /const exploreLinks =/);
  assert.match(footer, /exploreLinks\.map/);
  assert.match(footer, /<Link href=\{item.href\}/);
  assert.match(home, /categoryChips\.map\(\(\{ label, Icon, href \}\)/);
  assert.match(home, /href=\{href\}/);
  assert.match(home, /encodeURIComponent\(service\.title\)/);
  assert.match(contact, /new URLSearchParams\(window\.location\.search\)/);
  assert.match(contact, /helpTopicToCategory\[topic\]/);
  assert.match(contact, /allCategories\.some/);
  assert.match(contact, /id="consultation-form".*scroll-mt-28/);

  // Preserve the prominent business name while Google Ads review is ongoing.
  assert.match(home, /ResolveUS provides practical guidance/);
  assert.match(footer, /Legal operator: A V Food Factory/);
});

test('international phone presentation is visible, consistent and clickable', () => {
  const homepage = fs.readFileSync('src/app/page.tsx', 'utf8');
  const contact = fs.readFileSync('src/app/contact/page.tsx', 'utf8');
  const footer = fs.readFileSync('src/components/SiteFooter.tsx', 'utf8');
  const header = fs.readFileSync('src/components/SiteHeader.tsx', 'utf8');
  const dash = fs.readFileSync('src/app/dashprotection/page.tsx', 'utf8');
  for (const [path, source] of [
    ['home', homepage],
    ['contact', contact],
    ['footer', footer],
    ['dashprotection', dash],
  ]) {
    assert.match(source, /href="tel:\+18662521325"/, path);
    assert.match(source, /\+1 \(866\) 252-1325/, path);
    assert.match(source, /International: \+18662521325/, path);
  }
  assert.match(header, /\+1 \(866\) 252-1325/);
  assert.doesNotMatch([homepage, contact, footer, header, dash].join('\n'), /844.{0,8}369.{0,8}3312|18443693312|833.{0,8}216.{0,8}2311|18332162311/);
});

test('all customer-facing phone references use the confirmed active ResolveUS line', () => {
  const sources = [
    'src/components/SiteHeader.tsx',
    'src/components/SiteFooter.tsx',
    'src/app/contact/page.tsx',
    'src/app/dashprotection/page.tsx',
    'src/components/DashProtectionEnquiry.tsx',
    'src/app/layout.tsx',
    'src/app/page.tsx',
    'src/app/api/send-email/route.ts',
    'src/app/api/chat/route.ts',
    'src/lib/dashprotection.ts',
    'src/lib/chatKnowledge.ts',
  ];
  const application = sources.map(file => fs.readFileSync(file, 'utf8')).join('\n');
  assert.doesNotMatch(application, /844.{0,8}369.{0,8}3312|18443693312|833.{0,8}216.{0,8}2311|18332162311/);
  assert.match(application, /\(866\) 252-1325/);
  assert.match(application, /tel:\+18662521325/);
  assert.match(application, /telephone: "\+1-866-252-1325"/);
  for (const file of sources) {
    const text = fs.readFileSync(file, 'utf8');
    for (const [, dial] of text.matchAll(/tel:([^"']+)/g)) {
      assert.equal(dial, '+18662521325', file);
    }
  }
});

test('new phone number and public brand presentation are consistent', () => {
  const files = ['src/components/SiteHeader.tsx', 'src/components/SiteFooter.tsx', 'src/app/contact/page.tsx', 'src/app/page.tsx', 'src/app/api/send-email/route.ts', 'src/app/layout.tsx'];
  const application = files.map(file => fs.readFileSync(file, 'utf8')).join('\n');
  assert.ok(!application.includes('312-1044') && !application.includes('18443121044'));
  assert.ok(application.includes('(866) 252-1325') && application.includes('+18662521325'));
  for (const file of ['src/components/SiteHeader.tsx', 'src/components/SiteFooter.tsx', 'src/app/contact/page.tsx', 'src/app/page.tsx']) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/tel:([^\"']+)/g)) assert.equal(match[1], '+18662521325');
  }
  const faq = fs.readFileSync('src/app/faq-page/page.tsx', 'utf8');
  assert.match(faq, /does not accept or record payments/);
});


test('header phone number is visible without a desktop breakpoint or an open menu', () => {
  const header = fs.readFileSync('src/components/SiteHeader.tsx', 'utf8');
  const phoneLinks = [...header.matchAll(/<a href="tel:\+18662521325" className="([^"]+)"/g)];
  assert.equal(phoneLinks.length, 1);
  assert.match(phoneLinks[0][1], /(?:^|\s)inline-flex(?:\s|$)/);
  assert.doesNotMatch(phoneLinks[0][1], /(?:^|\s)(?:\S+:)?hidden(?:\s|$)/);
  assert.match(phoneLinks[0][1], /whitespace-nowrap/);
  assert.match(phoneLinks[0][1], /min-h-11/);
  assert.ok(phoneLinks[0].index < header.indexOf('{open && ('));
  assert.match(header, /Open navigation menu/);
});


test('homepage prioritizes phone calls alongside consultation and retains topic navigation', () => {
  const home = fs.readFileSync('src/app/page.tsx', 'utf8');
  const hero = home.slice(home.indexOf('<section'), home.indexOf('</section>'));
  const phone = hero.match(/<a href="tel:\+18662521325" className="([^"]+)"/);
  assert.ok(phone, 'Hero has an actionable phone button');
  assert.match(phone[1], /min-h-14/);
  assert.match(phone[1], /whitespace-nowrap/);
  assert.match(hero, /<PhoneCall[^>]*\/> \+1 \(866\) 252-1325/);
  assert.match(hero, /href="\/contact#consultation-form"/);
  assert.match(hero, /sm:flex-wrap/);
  assert.match(hero, /Not sure where to start\?/);
  assert.match(hero, /href="#categories"[^>]*>Browse Help Topics/);
  assert.doesNotMatch(hero, /Prefer to call\?/);
  assert.match(home, /International: \+18662521325/);
});
