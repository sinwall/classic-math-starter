import Image from "next/image"
import Reader from '../../../../components/reader/Reader'
import {IdName, LayerContent, SectionContent, SectionsData, ParagraphsData, BookRow} from '../../../../utils/utils'
import {query} from '../../../../db/query'
import { JSX } from "react"

type RouteParams = {
    book_id__section_id: string
}


/** 독서 화면 질의가 돌려주는 원본 데이터. 행이 없으면 null이다. (json_agg와 row_to_json은 행이 없을 때 []가 아니라 NULL을 돌려준다.) */
type FetchedReaderData = {
    book: BookRow | null,
    sections: SectionsData[] | null,
    paragraphs: ParagraphsData[] | null
}

/** Reader 컴포넌트에 넘길 값. DB 행의 모양을 모르는 하위 컴포넌트가 쓰기 좋게 미리 분류해 둔 것이다. */
type ReaderData = {
    author: IdName,
    book: IdName,
    section: IdName,
    sections: IdName[],
    content: SectionContent,
    dgm_authors: string[]
}

const NOT_FOUND_MESSAGE = "해당하는 자료를 찾을 수 없습니다.";

/**
 * 질의 결과(DB 행)를 Reader 컴포넌트가 쓰는 값으로 분류한다.
 * @param fetched 질의 결과
 * @param section_id_param 주소에서 읽은 섹션 ID. 빈 문자열이면 책의 기본 섹션(books.default_section_id)이다.
 * @throws 책이나 선택한 섹션이 없을 때
 */
function buildReaderData(fetched: FetchedReaderData, section_id_param: string): ReaderData {
    const book_row = fetched.book;
    if (book_row === null) {
        throw new Error(NOT_FOUND_MESSAGE);
    }
    const section_rows: SectionsData[] = fetched.sections ?? [];

    const section_id: string = (section_id_param === '') ? book_row.default_section_id : section_id_param;
    const section_name: string | undefined = section_rows.find(row => row.section_id === section_id)?.section_name;
    if (section_name === undefined) {
        throw new Error(NOT_FOUND_MESSAGE);
    }

    const author: IdName = {id: book_row.author_id, name: book_row.author_name};
    const book: IdName = {id: book_row.book_title_id, name: book_row.book_title_name};
    const section: IdName = {id: section_id, name: section_name};
    const sections: IdName[] = section_rows.map(row => ({id: row.section_id, name: row.section_name}));

    // 이미지 정보도 texts.paragraphs에 layer_type_id 'IMG'인 행으로 들어 있다. (content: '{book}/images/{section}_{author}.png')
    // 이미지 행은 다이어그램 작성자 목록을 만드는 데만 쓰고, 본문 레이어에서는 뺀다.
    const all_paragraph_rows: ParagraphsData[] = fetched.paragraphs ?? [];
    const dgm_authors: string[] = all_paragraph_rows
        .filter(row => row.layer_type_id === 'IMG')
        .map(row => {
            const file_name = row.content.split('/').pop() ?? '';
            return file_name.slice(file_name.indexOf('_') + 1).replace(/\.png$/, '');
        });
    const paragraph_rows: ParagraphsData[] = all_paragraph_rows.filter(row => row.layer_type_id !== 'IMG');

    // layer_type_id and layer_type_name pairs, in order of first appearance
    const layer_types: IdName[] = [];
    for (const row of paragraph_rows) {
        if (!layer_types.some(layer_type => layer_type.id === row.layer_type_id)) {
            layer_types.push({id: row.layer_type_id, name: row.layer_type_name});
        }
    }
    const layers: LayerContent[] = layer_types.map(layer_type => {
        const contents: string[] = paragraph_rows
            .filter(row => row.layer_type_id === layer_type.id)
            .map(row => row.content);
        return {n_paragraphs: contents.length, layer_type: layer_type, paragraphs: contents};
    });
    const content: SectionContent = {
        n_layers: layer_types.length,
        layer_types: layer_types,
        layers: layers
    };

    return {author, book, section, sections, content, dgm_authors};
}


export default async function Home(
    context: { params: Promise<RouteParams> }
) {
    const params: RouteParams = await context.params;

    // read and parse book_id and section_id from params
    const [book_id, section_id_param, ..._]: string[] = params.book_id__section_id.split('__');
    // query neon db once to get (1) the book (texts.books), from which author name and book name are read,
    // (2) sections in the same book, from which section names are read,
    // and (3) paragraphs in the selected section. If section_id is empty, the book's default section (texts.books.default_section_id) is selected.
    // json_agg and row_to_json return NULL (not []) when there is no row.
    const [fetched] = await query<FetchedReaderData>(
        `WITH b AS (
             SELECT *
             FROM texts.books
             WHERE book_title_id = $1
         ),
         s AS (
             SELECT *
             FROM texts.sections
             WHERE book_title_id = $1
         )
         SELECT
             (SELECT row_to_json(b) FROM b) AS book,
             (SELECT json_agg(s ORDER BY s.id) FROM s) AS sections,
             (SELECT json_agg(p ORDER BY p.id)
              FROM texts.paragraphs p
              WHERE p.book_title_id = $1
                AND p.section_id = COALESCE(NULLIF($2::text, ''), (SELECT default_section_id FROM b))) AS paragraphs`,
        [book_id, section_id_param]
    );
    const {author, book, section, sections, content, dgm_authors} = buildReaderData(fetched, section_id_param);
    return (
        <Reader author={author} book={book} section={section} 
        sections={sections} content={content} dgm_authors={dgm_authors}/>
    );
}