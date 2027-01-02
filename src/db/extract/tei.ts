import assert from 'node:assert';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import xpath from 'xpath';
import type { SectionsData, ParagraphsData } from '../tables.ts';

const TEI_NS = "http://www.tei-c.org/ns/1.0";
const XML_NS = "http://www.w3.org/XML/1998/namespace";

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

  // const basic_data: BasicData = {
  //   book_title_id,
  //   book_title_name,
  //   author_id,
  //   author_name,
  //   section_id_name_map: new Map()
  // };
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
      // basic_data.section_id_name_map.set(sections_id[sectionIndex], getRequiredAttribute(el, "n"));
    }
  }

  return {sections_data, paragraphs_data};
}

export { extractTEIMetadata };
export type { BasicData };
