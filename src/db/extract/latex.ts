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

export { stripLatexComments, extractParagraphBySection };
