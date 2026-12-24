import assert from 'node:assert';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import xpath from 'xpath';
import pg, { type Client } from 'pg';
import { fetchGithubFile, fetchGithubDir } from './github.ts';
import {
  TABLE_SPECS, BOOK_KEYS, SECTION_KEYS, PARAGRAPH_KEYS,
  type TableName, type PgType, type SectionsData, type ParagraphsData, type BookRow,
} from './tables.ts';

const TEI_NS = "http://www.tei-c.org/ns/1.0";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const GITHUB_ID = "sinwall";
const GITHUB_REPO = "classics_in_mathematics_texts";

type Column = string | number;

interface BasicData {
  book_title_id: string;
  book_title_name: string;
  author_id: string;
  author_name: string;
  section_id_name_map: Map<string, string>;
}

// TEI 네임스페이스를 인식하는 xpath 셀렉터
const select = xpath.useNamespaces({ tei: TEI_NS, xml: XML_NS });

function isElement(node: unknown): node is Element {
  return typeof node === 'object' && node !== null && 'nodeType' in node && node.nodeType === 1;
}

/** xmldom의 노드 타입은 DOM lib의 Node와 달라서, 런타임 검사를 거쳐 xpath가 받는 Node로 좁힌다. */
function toXPathNode(value: unknown): Node {
  if (typeof value !== 'object' || value === null || !('nodeType' in value) || typeof value.nodeType !== 'number') {
    throw new Error('Expected an XML node.');
  }
  return value as Node;
}

/** xpath 결과가 노드 집합이고 모두 Element인지 확인하고 돌려준다. */
function selectElements(expression: string, node: Node): Element[] {
  const result = select(expression, node);
  if (!Array.isArray(result)) {
    throw new Error(`XPath did not return a node set: ${expression}`);
  }
  return result.map((item) => {
    if (!isElement(item)) {
      throw new Error(`XPath returned a non-element node: ${expression}`);
    }
    return item;
  });
}

function selectFirstElement(expression: string, node: Node): Element {
  const [first] = selectElements(expression, node);
  if (!first) {
    throw new Error(`No element matches XPath: ${expression}`);
  }
  return first;
}

const serializer = new XMLSerializer();

type XmldomNode = Parameters<XMLSerializer['serializeToString']>[0];

/** 요소의 자식들(텍스트와 태그)을 XML 문자열로 직렬화한다. 브라우저 DOM의 innerHTML에 해당한다. */
function innerXml(el: Element): string {
  return Array.from(el.childNodes)
    // DOM lib의 ChildNode와 xmldom의 Node는 타입이 달라서 직렬화기가 받는 타입으로 좁힌다.
    .map((node) => serializer.serializeToString(node as unknown as XmldomNode))
    .join('')
    // 자식을 단독으로 직렬화하면 최상위 자식마다 붙는 TEI 네임스페이스 선언을 뗀다.
    .replaceAll(` xmlns="${TEI_NS}"`, '');
}

/** xml:id 속성값을 네임스페이스 인지 방식으로 안전하게 읽는다. */
function getXmlId(el: Element): string | null {
  return el.getAttributeNS(XML_NS, 'id') || el.getAttribute('xml:id') || null;
}

/** xml:id가 prefix로 시작하는지 확인하고 prefix를 뗀 나머지를 돌려준다. */
function stripXmlIdPrefix(el: Element, prefix: string, what: string): string {
  const id = getXmlId(el);
  assert(id !== null && id.startsWith(prefix), `Unexpected ${what} id format: ${id}`);
  return id.substring(prefix.length);
}

/** getAttribute의 래퍼. 속성이 없으면 null 대신 에러를 던진다. */
function getRequiredAttribute(el: Element, name: string): string {
  const value = el.getAttribute(name);
  if (value === null) {
    throw new Error(`<${el.tagName}> 요소에 '${name}' 속성이 없습니다.`);
  }
  return value;
}

const LAYER_TYPE_MAP = new Map([
  ["ELH", "GRK"],
  ["KOR", "KOR"],
  ["MAT", "Math"],
  // ["CMT", "Comment"]
]);

function extractTEIMetadata(xmlString: string) {
  const doc = new DOMParser({
    onError: (level, msg) => {
      if (level === 'error' || level === 'fatalError') {
        throw new Error(`XML ${level}: ${msg}`);
      }
    },
  }).parseFromString(xmlString, 'text/xml');
  const root = toXPathNode(doc);

  // 1) 제목: <title> 중 xml:id를 가진 것 (예: type="main")
  const book_title = selectFirstElement("//tei:titleStmt/tei:title//tei:title[@xml:id and @type=\"main\"]", root);
  const book_title_id = stripXmlIdPrefix(book_title, "title-", "title");
  const book_title_name = (book_title.textContent ?? '').trim();

  // 2) role="original"인 저자
  const author = selectFirstElement('//tei:titleStmt/tei:author[@role=\"original\"]', root);
  const author_id = stripXmlIdPrefix(author, "author-", "author");
  const author_name = (author.textContent ?? '').trim();

  // console.log(book_title_id, book_title_name, author_id, author_name)
  // 3) 각 section
  const sections = selectElements('//tei:div[@type="section"]', root);
  const sections_id = sections.map((el) => stripXmlIdPrefix(el, "section-", "section"));

  const basic_data: BasicData = {
    book_title_id,
    book_title_name,
    author_id,
    author_name,
    section_id_name_map: new Map()
  };
  const sections_data: SectionsData[] = sections.map((el, i) => ({
    book_title_id,
    book_title_name,

    author_id,
    author_name,

    section_id: sections_id[i],
    section_name: getRequiredAttribute(el, "n"),

    has_layer_ELH: Math.min(1, selectElements(".//tei:div[@type=\"layer\" and @n=\"ELH\"]", el).length),
    has_layer_KOR: Math.min(1, selectElements(".//tei:div[@type=\"layer\" and @n=\"KOR\"]", el).length),

    has_layer_MAT: 0,

    image_names: "",
  }));
  const paragraphs_data: ParagraphsData[] = [];
  for (const [sectionIndex, el] of sections.entries()) {
    for (const layer of selectElements('./tei:div[@type="layer"]', el)) {
      const paragraphs = selectElements('./tei:p', layer);
      const layer_type_id = layer.getAttribute("n");
      const layer_type_name = layer_type_id === null ? undefined : LAYER_TYPE_MAP.get(layer_type_id);
      if (layer_type_id === null || layer_type_name === undefined) {
        continue;
      }

      for (const [paragraph_no, p] of paragraphs.entries()) {
        paragraphs_data.push({
          book_title_id,
          book_title_name,

          author_id,
          author_name,

          section_id: sections_id[sectionIndex],
          section_name: getRequiredAttribute(el, "n"),

          paragraph_no,

          layer_type_id,
          layer_type_name,

          content: innerXml(p).trim(),
        });
      }

      // basic_data.section_id_name_map.set(book_title_id) = book_title_name;
      // basic_data.section_id_name_map.set(author_id) = author_name;
      basic_data.section_id_name_map.set(sections_id[sectionIndex], getRequiredAttribute(el, "n"));
    }
  }

  return {sections_data, paragraphs_data, basic_data};
}

/** 각 section의 image_names를 그 section_id로 시작하는 이미지 이름들로 채운다. */
function rearrangeImageInfo(
  image_name_list: string[],
  metadata_TEI: SectionsData[],
  paragraphs_TEI: ParagraphsData[],
): void {
  for (const section of metadata_TEI) {
    const sectionImageNames = image_name_list.filter((image_name) => image_name.startsWith(section.section_id));
    section.image_names = sectionImageNames.join(";");

    for (const [paragraph_no, image_name] of sectionImageNames.entries()) {
      paragraphs_TEI.push({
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
}

const TITLE_COMMAND_NAME = "whatIsTitle";
const AUTHOR_COMMAND_NAME = "whoIsAuthor";
const SECTION_ENVIRONMENT_NAME = "sectio";
const PARAGRAPH_COMMAND_NAME = "paragraphus";

function stripLatexComments(text: string): string {
  let result = '';
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    // 백슬래시 다음 문자는 이스케이프된 것으로 보고 그대로 복사 (\%, \\, \{ 등)
    if (ch === '\\' && i + 1 < text.length) {
      result += ch + text[i + 1];
      i += 2;
      continue;
    }

    // 이스케이프되지 않은 '%' → 개행문자까지(개행문자 포함) 통째로 건너뜀
    if (ch === '%') {
      while (i < text.length && text[i] !== '\n') {
        i++;
      }
      if (i < text.length) {
        i++; // 개행문자(\n)까지 함께 삼킴
      }
      continue;
    }

    result += ch;
    i++;
  }

  return result;
}

function findMatchingBrace(str: string, startIndex: number): number {
  if (str[startIndex] !== '{') {
    throw new Error(`Expected '{' at index ${startIndex}, got '${str[startIndex]}'`);
  }
  let depth = 0;
  for (let i = startIndex; i < str.length; i++) {
    const ch = str[i];
    // 백슬래시로 이스케이프된 중괄호(\{ 또는 \})는 건너뛴다.
    if (ch === '\\' && (str[i + 1] === '{' || str[i + 1] === '}')) {
      i++; // 다음 문자(이스케이프된 중괄호)까지 함께 건너뜀
      continue;
    }

    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }

  return -1; // 짝이 맞지 않음
}

function parseBraceArgument(str: string, afterCommandIndex: number): { content: string; endIndex: number } {
  let i = afterCommandIndex;

  // 명령어와 '{' 사이의 공백/개행 허용
  while (i < str.length && /\s/.test(str[i])) {
    i++;
  }

  if (str[i] !== '{') {
    return { content: "", endIndex: i };
  }

  const closeIndex = findMatchingBrace(str, i);
  if (closeIndex === -1) {
    return { content: "", endIndex: i };
  }

  const content = str.slice(i + 1, closeIndex);
  return { content, endIndex: closeIndex };
}

function findSectionBlocks(text: string): { id: string; body: string }[] {
  const blocks: { id: string; body: string }[] = [];
  const beginRe = new RegExp(`\\\\begin\\{${SECTION_ENVIRONMENT_NAME}\\}`, 'g');
  let match: RegExpExecArray | null;

  while ((match = beginRe.exec(text)) !== null) {
    const beginTagEnd = match.index + match[0].length;

    // \begin{sectio} 바로 뒤에 오는 {id} 인자 파싱
    const idArg = parseBraceArgument(text, beginTagEnd);
    if (!idArg) {
      throw new Error(`\\begin{${SECTION_ENVIRONMENT_NAME}} 뒤에서 id 인자를 찾지 못했습니다 (index ${match.index}).`);
    }

    const id = idArg.content.trim();
    const bodyStart = idArg.endIndex + 1;

    // 대응하는 \end{sectio} 찾기
    const endRe = new RegExp(`\\\\end\\{${SECTION_ENVIRONMENT_NAME}\\}`, 'g');
    endRe.lastIndex = bodyStart;
    const endMatch = endRe.exec(text);

    if (!endMatch) {
      throw new Error(`\\end{${SECTION_ENVIRONMENT_NAME}}를 찾지 못했습니다 (index ${bodyStart}).`);
    }

    const body = text.slice(bodyStart, endMatch.index);
    blocks.push({ id, body });
    // 다음 \begin{sectio} 탐색은 이 \end{sectio} 이후부터 재개
    beginRe.lastIndex = endMatch.index + endMatch[0].length;
  }
  return blocks;
}

function extractParagraphList(body: string): string[] {
  const results: string[] = [];
  const cmdRe = new RegExp(`\\\\${PARAGRAPH_COMMAND_NAME}`, 'g');
  let match: RegExpExecArray | null;

  while ((match = cmdRe.exec(body)) !== null) {
    const afterCmd = match.index + match[0].length;
    const arg = parseBraceArgument(body, afterCmd);

    if (!arg) {
      throw new Error(`\\paragraphus 뒤에서 {..} 인자를 찾지 못했습니다 (index ${match.index}).`);
    }
    results.push(
      arg.content.trim()
        .replace(/\\\s+/g, ' ') // \ 다음 공백 → 공백
        .replace(/~+/g, ' ')    // ~ → 공백
        .replace(/\\\n/g, ' ')   // \n → 공백
        .replace(/\s+/g, ' ')    // 연속 공백 → 공백
        .trim()
    );

    // 다음 탐색 위치를 이 인자 끝 이후로 이동
    cmdRe.lastIndex = arg.endIndex + 1;
  }
  return results;
}

function extractParagraphBySection(texContent: string): { id: string; paragraphs: string[] }[] {
  const blocks = findSectionBlocks(texContent);
  const result: { id: string; paragraphs: string[] }[] = [];

  for (const { id, body } of blocks) {
    result.push({ id, paragraphs: extractParagraphList(body) });
  }

  return result;
}

/**
 * 행 배열을 TSV로 저장한다. 원격 DB의 IDENTITY 열처럼, 입력과 별개로 맨 앞에 1부터 시작하는 연번 id 열을 붙인다.
 * id는 파일마다(테이블마다) 새로 매긴다.
 */
function writeTSV<K extends string>(rows: readonly Record<K, Column>[], keys: readonly K[], filePath: string): void {
  const header = ['id', ...keys].join('\t');
  const lines = rows.map((row, i) => [i + 1, ...keys.map((key) => row[key])].join('\t'));
  const tsvContent = [header, ...lines].join('\n');
  fs.writeFileSync(filePath, tsvContent, 'utf-8');
}

// ---------------------------------------------------------------------------
// Neon(Postgres) 적재
// ---------------------------------------------------------------------------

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
 * 실제 DB의 texts 테이블 구조가 TABLE_SPECS와 같은지 확인한다. 다르면 오류로 멈춘다.
 * schema.sql은 CREATE TABLE IF NOT EXISTS라서 이미 있는 테이블은 고쳐 주지 않는다.
 * 그래서 DB가 예전 정의 그대로 남아 있으면 적재 도중에 엉뚱한 오류(예: id NOT NULL 위반)로 드러난다.
 * 이를 적재 전에 알아보기 쉬운 메시지로 알려 준다.
 */
async function verifySchema(db: Client): Promise<void> {
  const { rows } = await db.query<{
    table_name: string; column_name: string; data_type: string; is_identity: string;
  }>(
    `SELECT table_name, column_name, data_type, is_identity
       FROM information_schema.columns
      WHERE table_schema = 'texts'`,
  );
  const problems: string[] = [];
  for (const [tableName, spec] of Object.entries(TABLE_SPECS)) {
    const actual = new Map(rows.filter((r) => r.table_name === tableName).map((r) => [r.column_name, r]));
    if (actual.size === 0) {
      problems.push(`texts.${tableName} 테이블이 없습니다.`);
      continue;
    }
    if (actual.get('id')?.is_identity !== 'YES') {
      problems.push(`texts.${tableName}.id가 GENERATED ALWAYS AS IDENTITY가 아닙니다.`);
    }
    const expected = new Map(Object.entries(spec).map(([key, type]) => [key.toLowerCase(), type]));
    for (const [column, type] of expected) {
      const found = actual.get(column);
      if (!found) problems.push(`texts.${tableName}.${column} 열이 DB에 없습니다.`);
      else if (found.data_type !== type) problems.push(`texts.${tableName}.${column}의 타입이 ${found.data_type}입니다(기대: ${type}).`);
    }
    for (const column of actual.keys()) {
      if (column !== 'id' && !expected.has(column)) {
        problems.push(`texts.${tableName}.${column} 열이 TABLE_SPECS(src/db/tables.ts)에 없습니다.`);
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`DB 스키마가 src/db/tables.ts와 다릅니다. schema.sql을 반영했는지 확인하세요.\n- ${problems.join('\n- ')}`);
  }
}

async function connectNeon(): Promise<Client> {
  const url = process.env.STORAGE_DATABASE_URL_UNPOOLED || process.env.STORAGE_DATABASE_URL;
  if (!url) {
    throw new Error('STORAGE_DATABASE_URL_UNPOOLED (또는 STORAGE_DATABASE_URL) 환경변수가 설정되어 있지 않습니다.');
  }
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  return db;
}

/**
 * writeTSV의 대체. 행 객체의 배열을 받아 tableName 테이블에 적재한다.
 * 기존 행은 지우지 않고 INSERT만 한다. 중복을 피하려면 호출하는 쪽(main)이 먼저 DELETE해야 한다.
 * 여러 책의 행이 섞여 있어도 된다.
 * 트랜잭션은 호출하는 쪽(main)이 BEGIN/COMMIT으로 감싼다.
 * @returns 적재한 행 수
 */
async function writeNeon<K extends string>(
  db: Client,
  rows: readonly Record<K, Column>[],
  keys: readonly K[],
  tableName: TableName,
): Promise<number> {
  // 테이블마다 다른 리터럴 타입을 열 이름 → PG 타입 맵으로 넓힌다. (키는 아래에서 런타임에 검사한다.)
  const spec: Readonly<Record<string, PgType>> = TABLE_SPECS[tableName];
  if (!spec) throw new Error(`알 수 없는 테이블: ${tableName}`);
  for (const key of keys) {
    if (!(key in spec)) throw new Error(`${tableName} 테이블에 없는 열: ${key}`);
  }

  const nRows = rows.length;
  if (nRows === 0) {
    // 가져오기 실패 등으로 빈 데이터가 오면 기존 데이터를 지우지 않고 멈춘다.
    throw new Error(`${tableName}: 적재할 행이 없습니다.`);
  }

  const table = `"${tableName}"`;
  // JS 쪽 키는 TSV 헤더 그대로(has_layer_ELH)지만, DB 열 이름은 Postgres 관례대로 소문자(has_layer_elh)다.
  // 그래야 나중에 SQL을 쓸 때 따옴표 없이 has_layer_elh라고 쓸 수 있다.
  const columns = keys.map((key) => `"${key.toLowerCase()}"`).join(', ');
  // 행 배열을 열마다 배열 하나로 모아 파라미터로 넘기고 unnest로 다시 행으로 펼친다.
  // 행 수가 늘어도 파라미터는 열 수만큼이다.
  const arrays = keys.map((key, i) => `$${i + 1}::${spec[key]}[]`).join(', ');

  await db.query(
    `INSERT INTO ${table} (${columns}) SELECT * FROM unnest(${arrays})`,
    keys.map((key) => rows.map((row) => row[key])),
  );
  return nRows;
}

/** 책 한 권(book_title_id 폴더)의 text.xml, 이미지 목록, modern.tex를 가져와 sections·paragraphs 행으로 만든다. */
async function extractFromSingleBook(book_title: string): Promise<{ metadata_TEI: SectionsData[]; paragraphs_TEI: ParagraphsData[] }> {
  const {ok: existsMainXML, content: mainXML} = await fetchGithubFile(GITHUB_ID, GITHUB_REPO, `${book_title}/text.xml`);
  if (!existsMainXML) {
    throw new Error(`Main XML file not found for book: ${book_title}`);
  }
  const {
    sections_data: metadata_TEI,
    paragraphs_data: paragraphs_TEI,
    basic_data,
  } = extractTEIMetadata(mainXML);

  const { ok: existsImageFolder, content: image_name_list_pre} = await fetchGithubDir(GITHUB_ID, GITHUB_REPO, `${book_title}/images`);
  if (existsImageFolder) {
    const image_name_list = image_name_list_pre.filter((item) => (item.type === "file")).map(item => item.name);
    rearrangeImageInfo(
      image_name_list,
      metadata_TEI,
      paragraphs_TEI,
    );

  }
  const { ok: existsModern, content: modernTeX } = await fetchGithubFile(GITHUB_ID, GITHUB_REPO, `${book_title}/modern.tex`);
  if (!existsModern) {
    return { metadata_TEI, paragraphs_TEI };
  }
  for (const {id:sectionId, paragraphs: paragraphList} of extractParagraphBySection(stripLatexComments(modernTeX))) {
    if (!basic_data.section_id_name_map.has(sectionId)) {
      throw new Error(`section '${sectionId}'의 이름을 text.xml에서 찾지 못했습니다.`);
    }
    const section = metadata_TEI.find((s) => s.section_id === sectionId);
    if (!section) { continue; }
    section.has_layer_MAT = paragraphList.length > 0 ? 1 : 0;
    for (const [paragraph_no, content] of paragraphList.entries()) {
      paragraphs_TEI.push({
        book_title_id: basic_data.book_title_id,
        book_title_name: basic_data.book_title_name,

        author_id: basic_data.author_id,
        author_name: basic_data.author_name,

        section_id: sectionId,
        section_name: basic_data.section_id_name_map.get(sectionId) ?? "",

        paragraph_no,

        layer_type_id: 'MAT',
        layer_type_name: 'Math',

        content,
      });
    }
  }
  return { metadata_TEI, paragraphs_TEI };
}

async function main(): Promise<number> {
  const {ok: existsTextRepo, content: list_at_root } = await fetchGithubDir(GITHUB_ID, GITHUB_REPO, '');
  if (!existsTextRepo) {
    throw new Error("No remote repository found.")
  }
  const books_data: BookRow[] = [];
  for (const item of list_at_root) {
    if (item.type !== 'dir') continue; // README 등 책 폴더가 아닌 항목은 건너뛴다.
    const {ok: existsBookMeta, content: book_meta } = await fetchGithubFile(GITHUB_ID, GITHUB_REPO, `${item.name}/meta.json`);
    if (!existsBookMeta) {
      throw new Error(`${item.name}/meta.json not found.`)
    }
    const parsed_book_meta: BookRow = parseBookMeta(book_meta, item.name);
    if (!parsed_book_meta.available) continue; // 아직 공개할 준비가 안 됨
    books_data.push(parsed_book_meta);
  }

  const sections_data: SectionsData[] = [];
  const paragraphs_data: ParagraphsData[] = [];
  for (const { book_title_id } of books_data) {
    const { metadata_TEI, paragraphs_TEI } = await extractFromSingleBook(book_title_id);
    sections_data.push(...metadata_TEI);
    paragraphs_data.push(...paragraphs_TEI);
  }

  if (process.argv.includes('--tsv')) {
    // 디버깅·비교용: 예전처럼 TSV 파일로 저장한다.
    writeTSV(books_data, BOOK_KEYS, '.tsv_output/books.tsv');
    writeTSV(sections_data, SECTION_KEYS, '.tsv_output/sections.tsv');
    writeTSV(paragraphs_data, PARAGRAPH_KEYS, '.tsv_output/paragraphs.tsv');
    return 0;
  }

  const db = await connectNeon();
  try {
    await verifySchema(db);
    await db.query('BEGIN');
    await db.query('SET LOCAL search_path TO texts')
    await db.query('DELETE FROM paragraphs');
    await db.query('DELETE FROM sections');
    await db.query('DELETE FROM books');
    const nBooks = await writeNeon(db, books_data, BOOK_KEYS, 'books');
    const nSections = await writeNeon(db, sections_data, SECTION_KEYS, 'sections');
    const nParagraphs = await writeNeon(db, paragraphs_data, PARAGRAPH_KEYS, 'paragraphs');
    await db.query('COMMIT');
    console.log(`books ${nBooks}행 적재 완료`);
    console.log(`sections ${nSections}행, paragraphs ${nParagraphs}행 적재 완료`);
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