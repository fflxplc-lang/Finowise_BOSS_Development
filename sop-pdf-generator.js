/**
 * boss/sop-pdf-generator.js — Zero-dependency pure-JS A4 branded SOP PDF generator.
 *
 * Strictly renders ONLY authorized metadata and steps from `sop-registry.json`.
 * NEVER invents rules, policy steps, or unverified text.
 * Always stamps an honest approval status banner:
 *   - Curated registry record (no original PDF uploaded yet)
 *   - DRAFT / Registry Extract (verify approval before circulation)
 *
 * Produces valid PDF 1.4 binary buffers using built-in Type1 Helvetica / Helvetica-Bold
 * fonts so it works identically on Windows and Linux VPS with zero npm/native dependencies.
 */
'use strict';

const PAGE_W = 595.28; // A4 width in pt
const PAGE_H = 841.89; // A4 height in pt
const MARGIN_L = 42;
const MARGIN_R = 42;
const CONTENT_W = PAGE_W - MARGIN_L - MARGIN_R;

function toPdfAscii(input) {
  return String(input == null ? '' : input)
    .replace(/\u20B9/g, 'Rs. ')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u2022/g, '*')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n|\r/g, '\n')
    // Keep printable ASCII (0x20-0x7E) and newlines so Helvetica renders cleanly everywhere
    .replace(/[^\x20-\x7E\n]/g, ' ');
}

function pdfEscape(str) {
  return toPdfAscii(str)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapText(text, maxChars) {
  const clean = toPdfAscii(text).replace(/\s+/g, ' ').trim();
  if (!clean) return [''];
  const words = clean.split(' ');
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur) {
      if (w.length <= maxChars) cur = w;
      else {
        for (let i = 0; i < w.length; i += maxChars) lines.push(w.slice(i, i + maxChars));
      }
    } else if (cur.length + 1 + w.length <= maxChars) {
      cur += ' ' + w;
    } else {
      lines.push(cur);
      if (w.length <= maxChars) cur = w;
      else {
        for (let i = 0; i < w.length; i += maxChars) lines.push(w.slice(i, i + maxChars));
        cur = '';
      }
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function classifyApproval(sop) {
  const hasWithhold = Array.isArray(sop.withholdSlides) && sop.withholdSlides.length > 0;
  const hasImageOnly = Array.isArray(sop.imageOnlySlides) && sop.imageOnlySlides.length > 0;
  const hasReviewNote = Boolean(sop.reviewNote && String(sop.reviewNote).trim());
  const isZipDraft = /^ZIP-/i.test(String(sop.docNo || '')) || /^zip-/i.test(String(sop.id || ''));
  const isCurated = sop.curated === true || (Boolean(sop.owner && String(sop.owner).trim()) && !isZipDraft && !hasWithhold && !hasReviewNote);
  if (isCurated && !hasWithhold && !hasReviewNote && !hasImageOnly) {
    return {
      status: 'curated_registry_only',
      label: 'APPROVED REGISTRY RECORD',
      detail: 'Generated from curated sop-registry.json steps. Original PDF file is not uploaded yet.',
      isDraft: false,
    };
  }
  const extra = [];
  if (hasReviewNote) extra.push(String(sop.reviewNote).trim());
  if (hasWithhold) extra.push('Contains withheld slides excluded from extract.');
  if (hasImageOnly) extra.push('Some original slides were image-only.');
  return {
    status: 'draft_verify_required',
    label: 'DRAFT - VERIFY APPROVAL BEFORE CIRCULATION',
    detail: extra.length
      ? extra.join(' ')
      : 'Generated strictly from sop-registry.json extract. Confirm Ops/Compliance approval before external use.',
    isDraft: true,
  };
}

function buildSopPdf(sop) {
  const s = sop || {};
  const approval = classifyApproval(s);
  const pages = [];
  let ops = [];
  let y = 0;

  const pushOp = (line) => ops.push(line);
  const rect = (x, yy, w, h, r, g, b) => {
    pushOp(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`);
    pushOp(`${x.toFixed(2)} ${yy.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
  };
  const strokeLine = (x1, y1, x2, y2, r, g, b, lw = 0.6) => {
    pushOp(`${lw} w`);
    pushOp(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG`);
    pushOp(`${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
  };
  const textAt = (font, size, x, yy, str, r = 0.04, g = 0.1, b = 0.19) => {
    pushOp(`BT /${font} ${size} Tf ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg ${x.toFixed(2)} ${yy.toFixed(2)} Td (${pdfEscape(str)}) Tj ET`);
  };

  const newPage = (isFirst) => {
    if (ops.length) pages.push(ops.join('\n'));
    ops = [];
    // Branded Freedom LifeX / Finowise header bar
    const hdrH = isFirst ? 68 : 38;
    rect(0, PAGE_H - hdrH, PAGE_W, hdrH, 0.086, 0.294, 0.369); // #164B5E teal
    rect(0, PAGE_H - hdrH - 4, PAGE_W, 4, 0.949, 0.361, 0.165); // #F25C2A orange accent
    if (isFirst) {
      textAt('F2', 10, MARGIN_L, PAGE_H - 22, 'FREEDOM LIFEX  |  FINOWISE  -  STANDARD OPERATING PROCEDURE', 0.95, 0.98, 0.99);
      const docTag = s.docNo ? `Doc No: ${s.docNo}` : `ID: ${s.id || 'SOP'}`;
      textAt('F1', 9, MARGIN_L, PAGE_H - 38, `${docTag}   |   Category: ${s.category || 'General'}   |   Date: ${s.date || 'N/A'}`, 0.80, 0.90, 0.92);
      textAt('F1', 8.5, MARGIN_L, PAGE_H - 53, `Owner: ${s.owner || 'Not specified'}   |   Source: ${s.source || 'sop-registry.json'}`, 0.80, 0.90, 0.92);
      y = PAGE_H - hdrH - 24;
    } else {
      const titleShort = toPdfAscii(s.title || s.id || 'SOP').slice(0, 72);
      textAt('F2', 9.5, MARGIN_L, PAGE_H - 23, `SOP: ${titleShort}`, 0.95, 0.98, 0.99);
      y = PAGE_H - hdrH - 24;
    }
  };

  const ensureSpace = (needed) => {
    if (y - needed < 56) newPage(false);
  };

  // Start Page 1
  newPage(true);

  // Title
  const titleLines = wrapText(s.title || s.id || 'Untitled SOP', 54);
  for (const tl of titleLines) {
    ensureSpace(22);
    textAt('F2', 15, MARGIN_L, y, tl, 0.086, 0.294, 0.369);
    y -= 20;
  }
  y -= 6;

  // Approval / Governance status banner
  const detailLines = wrapText(approval.detail, 86);
  const boxH = 26 + detailLines.length * 12;
  ensureSpace(boxH + 10);
  if (approval.isDraft) {
    rect(MARGIN_L, y - boxH, CONTENT_W, boxH, 1.0, 0.945, 0.910); // #FFF1E8
    strokeLine(MARGIN_L, y - boxH, MARGIN_L, y, 0.949, 0.361, 0.165, 3);
    textAt('F2', 9, MARGIN_L + 10, y - 14, approval.label, 0.761, 0.255, 0.047);
  } else {
    rect(MARGIN_L, y - boxH, CONTENT_W, boxH, 0.941, 0.992, 0.980); // #F0FDFA
    strokeLine(MARGIN_L, y - boxH, MARGIN_L, y, 0.059, 0.463, 0.431, 3);
    textAt('F2', 9, MARGIN_L + 10, y - 14, approval.label, 0.059, 0.463, 0.431);
  }
  let by = y - 27;
  for (const dl of detailLines) {
    textAt('F1', 8.5, MARGIN_L + 10, by, dl, 0.25, 0.29, 0.34);
    by -= 12;
  }
  y -= boxH + 18;

  // Procedure Steps section (strictly verbatim from sop.steps)
  ensureSpace(30);
  textAt('F2', 11.5, MARGIN_L, y, 'PROCEDURE STEPS (VERBATIM FROM REGISTRY)', 0.086, 0.294, 0.369);
  y -= 5;
  strokeLine(MARGIN_L, y, PAGE_W - MARGIN_R, y, 0.85, 0.88, 0.90, 0.8);
  y -= 16;

  const steps = Array.isArray(s.steps) ? s.steps.filter(x => x != null && String(x).trim()) : [];
  if (!steps.length) {
    textAt('F1', 9.5, MARGIN_L, y, 'No procedure steps are recorded in sop-registry.json yet. Contact Operations/Compliance.', 0.45, 0.48, 0.52);
    y -= 16;
  } else {
    steps.forEach((rawStep, idx) => {
      const lines = wrapText(String(rawStep), 82);
      const stepH = Math.max(16, lines.length * 13.5 + 6);
      ensureSpace(stepH);
      // Numbered teal pill
      rect(MARGIN_L, y - 9, 20, 14, 0.086, 0.294, 0.369);
      const numStr = String(idx + 1);
      textAt('F2', 8.5, MARGIN_L + (numStr.length > 1 ? 4.5 : 7.2), y - 5, numStr, 1, 1, 1);
      let sy = y - 5;
      for (const ln of lines) {
        textAt('F1', 9.5, MARGIN_L + 28, sy, ln, 0.08, 0.12, 0.18);
        sy -= 13.5;
      }
      y -= stepH;
      strokeLine(MARGIN_L + 28, y + 2, PAGE_W - MARGIN_R, y + 2, 0.93, 0.91, 0.89, 0.5);
      y -= 5;
    });
  }

  // Optional Keywords / Aliases section (strictly from registry)
  const kws = Array.isArray(s.keywords) ? s.keywords.filter(Boolean).slice(0, 20) : [];
  const aliases = Array.isArray(s.aliases) ? s.aliases.filter(Boolean).slice(0, 12) : [];
  if (kws.length || aliases.length) {
    ensureSpace(44);
    y -= 10;
    textAt('F2', 9.5, MARGIN_L, y, 'REGISTRY REFERENCE METADATA', 0.37, 0.42, 0.48);
    y -= 14;
    if (aliases.length) {
      for (const ln of wrapText('Also known as: ' + aliases.join(', '), 92)) {
        ensureSpace(14);
        textAt('F1', 8.5, MARGIN_L, y, ln, 0.37, 0.42, 0.48);
        y -= 12;
      }
    }
    if (kws.length) {
      for (const ln of wrapText('Keywords: ' + kws.join(', '), 92)) {
        ensureSpace(14);
        textAt('F1', 8.5, MARGIN_L, y, ln, 0.37, 0.42, 0.48);
        y -= 12;
      }
    }
  }

  pages.push(ops.join('\n'));

  // Stamp consistent footer + page numbers onto every page
  const totalPages = pages.length;
  const generatedIso = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  for (let i = 0; i < totalPages; i++) {
    const fOps = [
      '0.5 w',
      '0.870 0.850 0.830 RG',
      `${MARGIN_L.toFixed(2)} 38.00 m ${(PAGE_W - MARGIN_R).toFixed(2)} 38.00 l S`,
      `BT /F1 7.5 Tf 0.420 0.460 0.500 rg ${MARGIN_L.toFixed(2)} 25.00 Td (${pdfEscape('Source: authorized sop-registry.json (no AI-invented rules)  |  Generated: ' + generatedIso)}) Tj ET`,
      `BT /F2 7.5 Tf 0.250 0.300 0.350 rg ${(PAGE_W - MARGIN_R - 54).toFixed(2)} 25.00 Td (${pdfEscape('Page ' + (i + 1) + ' of ' + totalPages)}) Tj ET`,
    ].join('\n');
    pages[i] = pages[i] + '\n' + fOps;
  }

  // Assemble PDF 1.4 binary objects
  const objects = [];
  const addObj = (body) => { objects.push(body); return objects.length; };

  const f1Id = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const f2Id = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  const pagesId = addObj('__PAGES_PLACEHOLDER__');
  const pageIds = [];

  for (const stream of pages) {
    const len = Buffer.byteLength(stream, 'latin1');
    const contentId = addObj(`<< /Length ${len} >>\nstream\n${stream}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
      `/Resources << /Font << /F1 ${f1Id} 0 R /F2 ${f2Id} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);

  let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n`;
  out += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return { buffer: Buffer.from(out, 'latin1'), approval, pages: totalPages };
}

module.exports = { buildSopPdf, classifyApproval };
