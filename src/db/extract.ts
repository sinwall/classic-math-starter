import { fileURLToPath } from 'node:url';
import { GITHUB_ID, GITHUB_REPO, fetchGithubFile, fetchGithubDir } from './github.ts';
import {
  BOOK_KEYS, SECTION_KEYS, PARAGRAPH_KEYS,
  type SectionsData, type ParagraphsData, type BookRow,
} from './tables.ts';
import { extractTEIMetadata } from './extract/tei.ts';
import { stripLatexComments, extractParagraphBySection } from './extract/latex.ts';
import { writeTSV, connectNeon, verifySchema, writeNeon } from './extract/output.ts';

// GitHub 저장소의 책 폴더들을 읽어 texts 스키마의 세 테이블(books, sections, paragraphs) 행으로 만들고,
// Neon DB에 적재한다. (--tsv를 주면 .tsv_output/에 TSV 파일로 저장한다.)
// 파싱은 extract/tei.ts(text.xml)와 extract/latex.ts(modern.tex), 내보내기는 extract/output.ts가 맡고,
// 이 파일은 책 단위 조립과 전체 진행 순서를 맡는다.

/** meta.json 문자열을 검증해서 BookRow로 바꾼다. true/false는 smallint용 1/0으로 바꾼다. */
function parseBookMeta(text: string, dirName: string): BookRow {
  const meta: unknown = JSON.parse(text);
  if (typeof meta !== 'object' || meta === null) {
    throw new Error(`${dirName}/meta.json: 객체가 아닙니다.`);
  }
  const getString = (key: string): string => {
    const value = (meta as Record<string, unknown>)[key];
    if (typeof value !== 'string') {
      throw new Error(`${dirName}/meta.json: '${key}'가 문자열이 아닙니다.`);
    }
    return value;
  };
  const getFlag = (key: string): number => {
    const value = (meta as Record<string, unknown>)[key];
    if (typeof value !== 'boolean') {
      throw new Error(`${dirName}/meta.json: '${key}'가 boolean이 아닙니다.`);
    }
    return value ? 1 : 0;
  };
  return {
    author_id: getString('author_id'),
    author_name: getString('author_name'),
    book_title_id: getString('book_title_id'),
    book_title_name: getString('book_title_name'),
    default_section_id: getString('default_section_id'),
    public: getFlag('public'),
    available: getFlag('available'),
    complete: getFlag('complete'),
  };
}

/**
 * 각 section의 이미지(파일명이 '{section_id}_'로 시작하는 것)마다 layer_type_id 'IMG'인 문단 행을 만들어 돌려준다.
 */
function extractImageInfo(
  image_name_list: string[],
  metadata_TEI: SectionsData[],
): ParagraphsData[] {
  const image_paragraphs: ParagraphsData[] = [];
  for (const section of metadata_TEI) {
    const sectionImageNames = image_name_list.filter((image_name) => image_name.startsWith(section.section_id+'_'));
    // section.image_names = sectionImageNames.join(";");

    for (const [paragraph_no, image_name] of sectionImageNames.entries()) {
      image_paragraphs.push({
        book_title_id: section.book_title_id,
        book_title_name: section.book_title_name,
        author_id: section.author_id,
        author_name: section.author_name,
        section_id: section.section_id,
        section_name: section.section_name,
        paragraph_no,
        layer_type_id: 'IMG',
        layer_type_name: 'Image',
        content: `${section.book_title_id}/images/${image_name}`,
      });
    }
  }
  return image_paragraphs;
}

/**
 * modern.tex 내용에서 section별 문단을 뽑아 layer_type_id 'MAT'인 문단 행 리스트로 만들어 돌려준다.
 * metadata_TEI에 없는 section의 문단은 건너뛴다. 전달받은 인자는 수정하지 않는다.
 */
function extractMathContent(
  modernTeX: string,
  book_data: BookRow,
  metadata_TEI: SectionsData[],
): ParagraphsData[] {
  const math_paragraphs: ParagraphsData[] = [];
  for (const {id: sectionId, paragraphs: paragraphList} of extractParagraphBySection(stripLatexComments(modernTeX))) {
    const section = metadata_TEI.find((s) => s.section_id === sectionId);
    if (!section) { continue; }
    for (const [paragraph_no, content] of paragraphList.entries()) {
      math_paragraphs.push({
        book_title_id: book_data.book_title_id,
        book_title_name: book_data.book_title_name,

        author_id: book_data.author_id,
        author_name: book_data.author_name,

        section_id: sectionId,
        section_name: section.section_name,

        paragraph_no,

        layer_type_id: 'MAT',
        layer_type_name: 'Math',

        content,
      });
    }
  }
  return math_paragraphs;
}

/**
 * 책 한 권(book_title 폴더)의 meta.json, text.xml, 이미지 목록, modern.tex를 가져와 books·sections·paragraphs 행으로 만든다.
 * meta.json의 available이 아니면(아직 공개할 준비가 안 됨) text.xml 등을 가져오지 않고 빈 리스트들을 돌려준다.
 * book_data는 책 한 권이므로 원소가 하나인 리스트다(공개 준비가 안 된 책은 빈 리스트).
 */
async function extractFromSingleBook(
  book_title: string
): Promise<{ book_data: BookRow[]; metadata_TEI: SectionsData[]; paragraphs_TEI: ParagraphsData[] }> {
  const {ok: existsBookMeta, content: book_meta } = await fetchGithubFile(GITHUB_ID, GITHUB_REPO, `${book_title}/meta.json`);
  if (!existsBookMeta) {
    throw new Error(`${book_title}/meta.json not found.`)
  }
  const book_data: BookRow = parseBookMeta(book_meta, book_title);
  if (!book_data.available) return { book_data: [], metadata_TEI: [], paragraphs_TEI: [] }; // 아직 공개할 준비가 안 됨

  const {ok: existsMainXML, content: mainXML} = await fetchGithubFile(GITHUB_ID, GITHUB_REPO, `${book_title}/text.xml`);
  if (!existsMainXML) {
    throw new Error(`Main XML file not found for book: ${book_title}`);
  }
  const {
    sections_data: metadata_TEI,
    paragraphs_data: paragraphs_TEI
  } = extractTEIMetadata(mainXML);

  // append image data if exist
  const { ok: existsImageFolder, content: image_name_list_pre} = await fetchGithubDir(GITHUB_ID, GITHUB_REPO, `${book_title}/images`);
  if (existsImageFolder) {
    const image_name_list = image_name_list_pre.filter((item) => (item.type === "file")).map(item => item.name);
    paragraphs_TEI.push(...extractImageInfo(image_name_list, metadata_TEI));
  }

  // append tex texts if exist
  const { ok: existsModern, content: modernTeX } = await fetchGithubFile(GITHUB_ID, GITHUB_REPO, `${book_title}/modern.tex`);
  if (!existsModern) {
    const math_paragraphs = extractMathContent(modernTeX, book_data, metadata_TEI);
    paragraphs_TEI.push(...math_paragraphs);
    const math_section_ids = new Set(math_paragraphs.map((p) => p.section_id));
    for (const section of metadata_TEI) {
      if (math_section_ids.has(section.section_id)) section.has_layer_MAT = 1;
    }
  }
  return { book_data: [book_data], metadata_TEI, paragraphs_TEI };
}

async function main(): Promise<number> {
  const {ok: existsTextRepo, content: list_at_root } = await fetchGithubDir(GITHUB_ID, GITHUB_REPO, '');
  // README 등 책 폴더가 아닌 항목은 건너뛴다.
  const list_of_books = list_at_root.filter(item => item.type === 'dir');
  if (!existsTextRepo) {
    throw new Error("No remote repository found.")
  }
  const books_data: BookRow[] = [];
  const sections_data: SectionsData[] = [];
  const paragraphs_data: ParagraphsData[] = [];
  for (const item of list_of_books) {
    const extracted = await extractFromSingleBook(item.name);
    books_data.push(...extracted.book_data);
    sections_data.push(...extracted.metadata_TEI);
    paragraphs_data.push(...extracted.paragraphs_TEI);
  }

  if (process.argv.includes('--tsv')) {
    writeTSV(books_data, BOOK_KEYS, '.tsv_output/books.tsv');
    writeTSV(sections_data, SECTION_KEYS, '.tsv_output/sections.tsv');
    writeTSV(paragraphs_data, PARAGRAPH_KEYS, '.tsv_output/paragraphs.tsv');
    return 0;
  }

  const db = await connectNeon();
  try {
    await verifySchema(db);
    await db.query(`
      BEGIN;
      SET LOCAL search_path TO texts;
      DELETE FROM paragraphs;
      DELETE FROM sections;
      DELETE FROM books;
    `);
    const nBooks = await writeNeon(db, books_data, BOOK_KEYS, 'books');
    const nSections = await writeNeon(db, sections_data, SECTION_KEYS, 'sections');
    const nParagraphs = await writeNeon(db, paragraphs_data, PARAGRAPH_KEYS, 'paragraphs');
    await db.query('COMMIT');
    console.log(`books ${nBooks}행, sections ${nSections}행, paragraphs ${nParagraphs}행 적재 완료`);
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await db.end();
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

export { main, writeTSV, writeNeon, connectNeon, SECTION_KEYS, PARAGRAPH_KEYS, BOOK_KEYS };