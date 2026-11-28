const groups = {
  'uipath': ['ui path', 'studio uipath'], 'rpa': ['robotic process automation', 'process automation'],
  'javascript': ['js', 'ecmascript'], 'typescript': ['ts'], 'node.js': ['nodejs', 'node js'],
  'react': ['react.js', 'reactjs'], 'python': [], 'sql': ['postgresql', 'mysql', 'sqlite', 't-sql'],
  'c#': ['c sharp', 'dotnet', '.net'], 'c++': ['cplusplus'], 'java': [], 'golang': ['go language'],
  'power automate': ['powerautomate'], 'power bi': ['powerbi'], 'excel': ['microsoft excel'],
  'machine learning': ['ml'], 'data analysis': ['data analytics'], 'selenium': [], 'playwright': [],
  'rest api': ['restful', 'rest apis', 'rest api integration', 'api integration'],
  'quality assurance': ['qa', 'software testing', 'test automation'], 'docker': [], 'kubernetes': ['k8s'],
  'aws': ['amazon web services'], 'azure': [], 'git': [], 'html': ['html5'], 'css': ['css3'],
  'accounting': ['bookkeeping'], 'customer support': ['customer service'], 'linux': [], 'tableau': [],
  'orchestrator': ['uipath orchestrator'], 'vb.net': ['visual basic', 'vbnet'], 'salesforce': [], 'sap': []
};
const stop = new Set('the this will your with from into that their about have you our and for are as has an a of to in on at or is be by we work team experience skills role job years preferred required apply join looking ability strong company knowledge plus equivalent full time'.split(' '));
export const norm = value => String(value ?? '').normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}+#.]+/gu, ' ').replace(/\s+/g, ' ').trim();
const words = normalized => new Set(normalized.split(/[\s.]+/).filter(t => t.length > 2 && !stop.has(t)));
const searchable = normalized => ' ' + normalized.replace(/\.(?=\s|$)/g,'') + ' ';
const roleFamilies = [
  ['RPA Developer', ['RPA Automation Developer','Robotic Process Automation Developer','UiPath Developer','RPA Developer'], ['uipath','orchestrator']],
  ['Data Analyst', ['Business Intelligence Analyst','Data Analyst','Reporting Analyst'], ['data analysis','power bi','tableau']],
  ['Software Developer', ['Full Stack Developer','Full Stack Engineer','Software Developer','Software Engineer','Web Developer'], ['javascript','typescript','react','node.js']],
  ['Quality Assurance Engineer', ['Quality Assurance Engineer','QA Engineer','Software Tester','Test Automation Engineer'], ['quality assurance','selenium','playwright']],
  ['Machine Learning Engineer', ['Machine Learning Engineer','AI Engineer','Data Scientist'], ['machine learning','python']],
  ['Accountant', ['Chartered Accountant','Financial Accountant','Accountant','Bookkeeper'], ['accounting','excel']],
  ['Customer Support Specialist', ['Customer Service Representative','Customer Support Specialist','Customer Support Representative'], ['customer support','salesforce']],
  ['Marketing Specialist', ['Digital Marketing Specialist','Marketing Coordinator','Marketing Specialist','Social Media Manager'], ['digital marketing','seo']],
  ['HR Assistant', ['Human Resources Assistant','HR Assistant','Recruitment Coordinator'], ['human resources','recruitment']],
  ['Civil Engineer', ['Civil Engineer','Structural Engineer','Site Engineer'], ['autocad','civil engineering']],
  ['Graphic Designer', ['Graphic Designer','Visual Designer','UI Designer'], ['graphic design','adobe illustrator','figma']],
  ['Project Coordinator', ['Project Coordinator','Project Manager','Program Coordinator'], ['project management','agile']]
];
export const has = (value, term) => {
  const needle = norm(term);
  return !!needle && searchable(norm(value)).includes(' ' + needle + ' ');
};
export function inferSearchRoles(cv) {
  const text=searchable(norm(cv));
  return roleFamilies.map(([role,titles,signals])=>{
    const exact=titles.find(title=>text.includes(' '+norm(title)+' '));
    const evidence=signals.filter(signal=>[signal,...(groups[signal]||[])].some(term=>text.includes(' '+norm(term)+' '))).length;
    return {role:exact||role,score:(exact?10:0)+evidence};
  }).filter(item=>item.score>=2).sort((a,b)=>b.score-a.score).slice(0,3).map(item=>item.role);
}
const degree = value => /\b(?:ph\.?\s?d|doctorate)\b/i.test(value) ? 3
  : /\b(?:master(?:'s|s)?|m\.?sc|mba)\b/i.test(value) ? 2
    : /\b(?:bachelor(?:'s|s)?|b\.?sc|b\.?s\. degree|undergraduate degree)\b/i.test(value) ? 1 : 0;
const years = value => Math.min(40, Math.max(0, ...[...String(value).matchAll(/\b(\d{1,2})\s*(?:\+|[-–]\s*\d{1,2})?\s+years?(?=\s+(?:of |in |professional )?experience|\s+in\b)/gi)].map(m => Number(m[1]))));
export const suspicious = text => /\b(?:pay (?:an? |the )?(?:application|processing|training|registration) fee|gift cards? required|send (?:us )?your (?:otp|bank password)|(?:application|registration) fee required|guaranteed job for payment|upfront (?:fee|payment) required)\b/i.test(text);

export function prepareCandidate(cv,pref) {
  const normalized=norm(cv), text=searchable(normalized);
  const skills=[...new Set([...Object.keys(groups), ...pref.skills.map(norm)])].filter(Boolean).map(skill=>{
    const needles=[skill,...(groups[skill]||[])].map(term=>' '+norm(term)+' ');
    return {skill,needles,present:needles.some(needle=>text.includes(needle))};
  });
  return {cvWords:words(normalized),skills,roleTokens:pref.roles.map(role=>[...words(norm(role))]),haveDegree:degree(cv),haveYears:years(cv)};
}

export function match(job, cv, pref, candidate=prepareCandidate(cv,pref)) {
  const text = job.title + ' ' + job.description;
  const normalized=norm(text), jobText=searchable(normalized);
  const jobWords=words(normalized);
  const {cvWords,skills,roleTokens,haveDegree,haveYears}=candidate;
  const required=skills.filter(({needles})=>needles.some(needle=>jobText.includes(needle)));
  const matched=required.filter(({present})=>present).map(({skill})=>skill);
  const missing=required.filter(({present})=>!present).map(({skill})=>skill);
  const titleWords = words(norm(job.title));
  const roleFit = roleTokens.length
    ? Math.max(...roleTokens.map(tokens => tokens.filter(token => titleWords.has(token)).length / (tokens.length || 1)))
    : [...titleWords].filter(token => cvWords.has(token)).length / (titleWords.size || 1);
  const overlap = [...jobWords].filter(word => cvWords.has(word));
  const skillFit = required.length ? matched.length / required.length : Math.min(1, overlap.length / 7);
  const needDegree = degree(job.description);
  const needYears = years(job.description);
  const qualification = (needDegree ? (haveDegree >= needDegree ? 1 : 0) : 1);
  const experience = needYears ? Math.min(1, haveYears / needYears) : 1;
  const salary = job.data?.salary;
  const flags = [];
  const unknown = [];
  if (roleTokens.length && roleFit === 0) flags.push('Outside target roles');
  if (pref.workplace !== 'any' && job.workplace !== 'unknown' && pref.workplace !== job.workplace) flags.push('Workplace preference');
  if (pref.workplace !== 'any' && job.workplace === 'unknown') unknown.push('Workplace unconfirmed');
  if (pref.locations.length && job.location && !pref.locations.some(place => has(job.location, place))) {
    if (job.workplace !== 'remote') flags.push('Outside preferred location');
    else if (!has(job.location, 'worldwide') && !has(job.location, 'anywhere') && norm(job.location) !== 'remote') unknown.push('Remote eligibility unconfirmed');
    else if (norm(job.location) === 'remote') unknown.push('Remote geography unspecified');
  }
  if (pref.locations.length && !job.location) unknown.push('Location unspecified');
  if (pref.salary > 0) {
    if (salary?.max > 0 && salary.currency === pref.currency && salary.period === pref.period) {
      if (salary.max < pref.salary) flags.push('Below salary minimum');
      else if (!salary.min || salary.min < pref.salary) unknown.push('Salary range crosses minimum');
    } else unknown.push('Comparable salary unavailable');
  }
  if (suspicious(text)) flags.push('Potential payment or credential scam');
  if (needDegree > haveDegree || needYears > haveYears) unknown.push('Review stated qualifications or experience');
  const score = Math.round(40 * skillFit + 30 * roleFit + 10 * qualification + 10 * experience + 10 * Math.min(1, overlap.length / 14));
  return {score: flags.length ? 0 : score, matched, missing, flags, unknown, needDegree, needYears, haveYears};
}

export function coverLetter(job, cv, pref, evidence=match(job,cv,pref)) {
  const { matched } = evidence;
  const first = 'I am applying for the ' + job.title + ' position at ' + job.company + '.';
  const second = matched.length
    ? 'I am particularly interested in how this role uses ' + new Intl.ListFormat('en').format(matched.slice(0, 5)) + '. My CV sets out my background, and I would welcome the opportunity to discuss how it fits the responsibilities of this role.'
    : 'My CV outlines my background. I would welcome the opportunity to discuss my interest in this role.';
  return ['Dear ' + job.company + ' hiring team,', first + ' ' + second, 'Thank you for considering my application.', 'Kind regards,\n' + [pref.first, pref.last].filter(Boolean).join(' ')].join('\n\n');
}
