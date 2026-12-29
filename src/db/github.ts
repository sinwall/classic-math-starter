import dotenv from "dotenv";
dotenv.config({path: ".env.local"});
const TOKEN = process.env.GITHUB_PAT;  //
if (!TOKEN) {
  throw new Error("No github token found.");
}

// 텍스트·이미지 원본이 있는 private 저장소
const GITHUB_ID = "sinwall";
const GITHUB_REPO = "classics_in_mathematics_texts";

interface GithubDirEntry {
  name: string;
  type: string;
}

interface FetchFileResult {
  ok: boolean;
  content: string;
}

interface FetchImageResult {
  ok: boolean;
  /** 응답 상태 코드. 호출하는 쪽에서 "없음(404)"과 "GitHub 쪽 오류"를 구분하는 데 쓴다. */
  status: number;
  content: ArrayBuffer;
}

interface FetchDirResult {
  ok: boolean;
  content: GithubDirEntry[];
}

function isGithubDirEntry(value: unknown): value is GithubDirEntry {
  return (
    typeof value === "object" && value !== null &&
    "name" in value && typeof value.name === "string" &&
    "type" in value && typeof value.type === "string"
  );
}

function fetchContents(user: string, repo: string, path: string): Promise<Response> {
  // https://docs.github.com/en/rest/repos/contents?apiVersion=2026-03-10#get-repository-content
  return fetch(
    `https://api.github.com/repos/${user}/${repo}/contents/${path}`,
    {
      headers: {
        Authorization: `token ${TOKEN}`,
        Accept: "application/vnd.github.raw+json",
      },
    }
  );
}

// https://docs.github.com/en/rest/repos/contents?apiVersion=2026-03-10#get-repository-content--status-codes
// 실패(!res.ok)는 예외 대신 ok: false로 알린다.
async function fetchGithubFile(user: string, repo: string, path: string): Promise<FetchFileResult> {
  const res = await fetchContents(user, repo, path);
  if (res.ok) {
    return { ok: true, content: await res.text() };
  } else {
    return { ok: false, content: "" };
  }
}

/**
 * 저장소의 이미지(바이너리) 파일을 받아 온다.
 * fetchGithubFile은 res.text()로 읽어서 바이너리가 깨지므로 arrayBuffer()로 따로 읽는다.
 * 실패해도 예외 대신 ok: false로 알린다. (네트워크 오류는 fetch가 던지는 예외 그대로다.)
 */
async function fetchGithubImage(user: string, repo: string, path: string): Promise<FetchImageResult> {
  const res = await fetchContents(user, repo, path);
  if (res.ok) {
    return { ok: true, status: res.status, content: await res.arrayBuffer() };
  } else {
    return { ok: false, status: res.status, content: new ArrayBuffer(0) };
  }
}

async function fetchGithubDir(user: string, repo: string, path: string): Promise<FetchDirResult> {
  const res = await fetchContents(user, repo, path);
  if (res.ok) {
    const json: unknown = await res.json();
    if (!Array.isArray(json) || !json.every(isGithubDirEntry)) {
      throw new Error(`Unexpected directory listing for ${path}.`);
    }
    return { ok: true, content: json };
  } else {
    return { ok: false, content: [] };
  }
}

export {
  GITHUB_ID,
  GITHUB_REPO,
  fetchGithubFile,
  fetchGithubImage,
  fetchGithubDir,
  type GithubDirEntry,
  type FetchFileResult,
  type FetchImageResult,
  type FetchDirResult,
};
