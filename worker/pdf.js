const printable = text => String(text).normalize('NFKD').replace(/[^\x20-\x7e]/g,' ').replace(/[\\()]/g,'\\$&');
const wrapped = line => {
  const chunks=String(line).match(/.{1,92}(?:\s+|$)|.{1,92}/g);
  return chunks?.map(s=>s.trim()) || [''];
};
const sectionHeadings=new Set(['APPLICATIONS RECORDED','RECRUITER REPLIES','VACANCIES TO REVIEW','NEXT ACTIONS']);
const replyLabels={phone_screen:'Phone screen',interview_cancelled:'Interview canceled',selection:'Selected or shortlisted'};

export function reportPdf(report) {
  const vacancies=report.vacancies||[];
  const lines = [
    'DAY  ' + report.day + '  /  ASIA/KARACHI', '',
    'Discovered vacancies: '+(report.discovered??report.matches), 'Matched vacancies: '+report.matches, 'Applications recorded: '+report.applied.length,
    'Recruiter replies recorded: '+report.replies.length, 'Pending or saved: '+report.pending.length, '',
    'APPLICATIONS RECORDED', ...report.applied.flatMap(item=>[item.company+' / '+item.title+' / '+item.applied_at.slice(0,16).replace('T',' ')+' UTC'+
      (item.channel==='email'?'':item.receipt?' / Receipt '+item.receipt:' / Recorded by candidate'),
      ...(item.channel==='email'?['CV emailed to '+item.recipient+' / Gmail message '+item.receipt]:[])]),
    ...(report.applied.length?[]:['No applications recorded for this report.']), '',
    'RECRUITER REPLIES', ...report.replies.map(item=>item.company+' / '+item.title+' / '+(replyLabels[item.status]||item.status)+(item.interview_at?' / '+item.interview_at:'')),
    ...(report.replies.length?[]:['No replies recorded for this report.']), '',
    'VACANCIES TO REVIEW', ...vacancies.map(item=>[item.company,item.title,item.source,item.location,item.score==null?'':item.score+'% match'].filter(Boolean).join(' / ')),
    ...(vacancies.length?[]:['No vacancy details saved for this report.']), '',
    'NEXT ACTIONS', ...report.pending.map(item=>item.company+' / '+item.title+' / '+item.status+(item.recipient?' / '+item.recipient:'')),
    ...(report.pending.length?[]:['Review new matches when you are ready.'])
  ].flatMap(wrapped);
  const pages=[[]];
  let page=pages[0], activeSection='';
  for(const line of lines) {
    const heading=sectionHeadings.has(line);
    if(page.length===43||(heading&&page.length>=42)) {
      page=[];
      pages.push(page);
      if(!heading&&line&&activeSection)page.push(activeSection+' (continued)');
    }
    if(heading)activeSection=line;
    if(line||page.length)page.push(line);
  }
  const objects=['',`<< /Type /Catalog /Pages 2 0 R >>`,
    `<< /Type /Pages /Kids [${pages.map((_,i)=>(5+i*2)+' 0 R').join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>'];
  const encoder=new TextEncoder();
  pages.forEach((lines,index)=>{
    const stream='q 0.07 0.13 0.17 rg 0 746 612 46 re f Q\n'+
      'BT /F1 17 Tf 1 1 1 rg 40 764 Td (JobHunter AI) Tj ET\n'+
      'BT /F1 9 Tf 1 1 1 rg 400 766 Td (CROWNIX TECHNOLOGIES) Tj ET\n'+
      'BT /F1 10 Tf 0.08 0.14 0.18 rg 40 720 Td 15 TL\n'+
      lines.map((line,i)=>{
        const heading=sectionHeadings.has(line)||line.endsWith(' (continued)');
        return (i?'T* ':'')+(heading?'/F2 10 Tf ':'')+'('+printable(line)+') Tj'+(heading?' /F1 10 Tf':'');
      }).join('\n')+'\nET\n'+
      `BT /F1 8 Tf 0.2 0.3 0.32 rg 40 32 Td (Private recruitment activity  |  Page ${index+1} of ${pages.length}) Tj ET\n`;
    const contentId=6+index*2;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`,
      `<< /Length ${encoder.encode(stream).length} >>\nstream\n${stream}endstream`);
  });
  let pdf='%PDF-1.4\n';
  const offsets=[0];
  for(let i=1;i<objects.length;i++) {
    offsets.push(pdf.length);
    pdf+=`${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref=pdf.length;
  pdf+=`xref\n0 ${objects.length}\n0000000000 65535 f \n`+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('');
  return encoder.encode(pdf+`trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
