// PDF offsets count bytes, so each character here represents one Latin-1 byte.
export function samplePdf(revision = 1): Buffer<ArrayBuffer> {
  let file = `%PDF-1.7\n%\xff\xfe\x00\x80 revision ${revision}\n`;
  const offsets: number[] = [];
  function object(body: string) {
    offsets.push(file.length);
    file += `${offsets.length} 0 obj\n${body}\nendobj\n`;
  }
  object('<< /Type /Catalog /Pages 2 0 R >>');
  object('<< /Type /Pages /Count 2 /Kids [3 0 R 5 0 R] /MediaBox [0 0 300 400] /Resources << >> >>');
  for (const color of ['0 0 1', '0 1 0']) {
    object(`<< /Type /Page /Parent 2 0 R /Contents ${offsets.length + 2} 0 R >>`);
    const stream = `${color} rg 25 25 250 350 re f\n`;
    object(`<< /Length ${stream.length} >>\nstream\n${stream}endstream`);
  }
  const xref = file.length;
  file += 'xref\n0 7\n0000000000 65535 f \n';
  for (const offset of offsets) file += `${String(offset).padStart(10, '0')} 00000 n \n`;
  file += `trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(file, 'latin1');
}
