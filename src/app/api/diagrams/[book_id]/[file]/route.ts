import { NextRequest, NextResponse } from 'next/server'
import { GITHUB_ID, GITHUB_REPO, fetchGithubImage } from '../../../../../db/github'

// private 저장소의 다이어그램 이미지를 서버에서 대신 받아 브라우저에 전달하는 프록시.
// GitHub 토큰은 서버(GITHUB_PAT)에만 있고 브라우저로 나가지 않는다.
// 주소: /api/diagrams/{book_id}/{section_id}_{author}.png → 저장소의 {book_id}/images/ 아래 같은 이름의 파일

interface RouteParams {
    book_id: string,
    file: string
}

// URL의 값이 그대로 GitHub 경로가 되므로 허용하는 글자를 좁힌다. 슬래시가 없고 파일명이 '.'로 시작하지 않아서
// '../' 같은 경로 이동으로 저장소의 다른 파일을 읽을 수 없다.
const BOOK_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const FILE_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.png$/;

// 이미지는 거의 바뀌지 않는다. 브라우저에 1일, CDN(공유 캐시)에 7일 보관하고, 만료 뒤에도 하루 동안은
// 옛 이미지를 먼저 보여 주면서 뒤에서 새로 받아 온다. 즉시 반영이 필요하면 파일 이름을 바꾸거나 이 값을 줄인다.
const CACHE_OK = 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400';
// 없는 파일을 반복 요청해도 GitHub API를 계속 부르지 않도록 짧게 캐시한다.
const CACHE_NOT_FOUND = 'public, max-age=60, s-maxage=300';

async function GET(
    req: NextRequest,
    context: { params: Promise<RouteParams> }
): Promise<NextResponse> {
    const { book_id, file } = await context.params;
    if (!BOOK_ID_PATTERN.test(book_id) || !FILE_PATTERN.test(file)) {
        return new NextResponse('Not found', { status: 404, headers: { 'Cache-Control': CACHE_NOT_FOUND } });
    }

    const image = await fetchGithubImage(GITHUB_ID, GITHUB_REPO, `${book_id}/images/${file}`);
    if (!image.ok) {
        if (image.status === 404) {
            return new NextResponse('Not found', { status: 404, headers: { 'Cache-Control': CACHE_NOT_FOUND } });
        }
        // 토큰 오류, 속도 제한 등 GitHub 쪽 문제는 캐시하지 않는다. (상세 내용은 브라우저에 알리지 않는다.)
        console.error(`GitHub image fetch failed: ${book_id}/images/${file} (status ${image.status})`);
        return new NextResponse('Bad gateway', { status: 502, headers: { 'Cache-Control': 'no-store' } });
    }
    return new NextResponse(image.content, {
        status: 200,
        headers: {
            // GitHub 응답의 Content-Type은 이미지 형식이 아니므로 확장자(.png)로 정한다.
            'Content-Type': 'image/png',
            'Cache-Control': CACHE_OK,
        },
    });
}

export { GET }
