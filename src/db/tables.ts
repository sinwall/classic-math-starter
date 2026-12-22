// texts 스키마의 테이블 구조를 TypeScript 쪽에서 한 번만 적어 둔 곳.
// 열을 추가·변경할 때는 schema.sql과 여기, 두 곳만 고치면 된다.
// 행 타입(SectionsData 등)과 열 순서(*_KEYS)는 모두 TABLE_SPECS에서 만들어진다.
// 이 파일은 타입과 상수만 가지므로 Next.js 쪽(utils.ts)과 extract.ts 양쪽에서 가져다 써도 된다.

export type PgType = 'integer' | 'smallint' | 'text';

// 테이블·열 이름은 SQL에서 파라미터로 넘길 수 없다. 그래서 여기 적힌 이름만 허용해서
// 이름이 곧 SQL에 들어가도 안전하게 한다. 값은 항상 파라미터($1, $2, ...)로만 넘긴다.
// 세 테이블 모두 id는 GENERATED ALWAYS AS IDENTITY라서 여기에 적지 않는다(적재할 때 넣지 않는다).
// 객체의 키 순서가 곧 TSV 열 순서이자 INSERT 열 순서다.
export const TABLE_SPECS = {
  books: {
    author_id: 'text', author_name: 'text', book_title_id: 'text', book_title_name: 'text',
    default_section_id: 'text', public: 'smallint', available: 'smallint', complete: 'smallint',
  },
  sections: {
    book_title_id: 'text', book_title_name: 'text',
    author_id: 'text', author_name: 'text', section_id: 'text', section_name: 'text',
    has_layer_ELH: 'smallint', has_layer_KOR: 'smallint', has_layer_MAT: 'smallint',
    image_names: 'text',
  },
  paragraphs: {
    book_title_id: 'text', book_title_name: 'text',
    author_id: 'text', author_name: 'text', section_id: 'text', section_name: 'text',
    layer_type_id: 'text', layer_type_name: 'text', paragraph_no: 'integer',
    content: 'text',
  },
} as const satisfies Record<string, Record<string, PgType>>;

export type TableName = keyof typeof TABLE_SPECS;

type TsType<T extends PgType> = T extends 'text' ? string : number;

/** 테이블 한 행의 타입. id는 DB가 매기므로 없다. smallint(boolean 용도 포함)와 integer는 number다. */
export type RowOf<T extends TableName> = {
  -readonly [K in keyof (typeof TABLE_SPECS)[T]]: TsType<(typeof TABLE_SPECS)[T][K] & PgType>;
};

export type BookRow = RowOf<'books'>;
export type SectionsData = RowOf<'sections'>;
export type ParagraphsData = RowOf<'paragraphs'>;

/** 테이블의 열 이름을 선언 순서대로 돌려준다. */
export function keysOf<T extends TableName>(table: T): (keyof RowOf<T> & string)[] {
  return Object.keys(TABLE_SPECS[table]) as (keyof RowOf<T> & string)[];
}

export const BOOK_KEYS = keysOf('books');
export const SECTION_KEYS = keysOf('sections');
export const PARAGRAPH_KEYS = keysOf('paragraphs');
