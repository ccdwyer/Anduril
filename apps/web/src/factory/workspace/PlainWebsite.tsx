import {
  PLAIN_SITE,
  type PlainSiteReason,
  type PlainSiteRefusal,
} from "@t3tools/contracts/factoryPlugins";
import type { FactoryRolesListProjectMembersResult } from "@t3tools/contracts/factoryRoles";
import { useGT } from "gt-react";

type Setup = NonNullable<FactoryRolesListProjectMembersResult["readiness"]>;
export type PlainSiteFiles = NonNullable<Setup["plainSite"]>;

/** What a new browser check starts with: the build command that was found, or the files as they are. */
export const offeredWebRecipe = (setup: Pick<Setup, "webBuildCommand" | "plainSite">) =>
  setup.webBuildCommand ?? (setup.plainSite ? PLAIN_SITE : undefined);

export const recipeLabel = (recipe: string, gt: ReturnType<typeof useGT>) =>
  recipe === PLAIN_SITE ? gt`No build step` : recipe;

export function PlainWebsiteNote({ site }: { site: PlainSiteFiles | undefined }) {
  const gt = useGT();
  const count = site?.leftOut ?? 0;
  const names =
    site?.leftOutNames.join(", ") + (count > (site?.leftOutNames.length ?? 0) ? ", …" : "");
  return (
    <>
      {gt`No build step. Factory opens index.html as it is. The page can also read the project’s other web files, such as JSON, text and PDF files.`}
      {count > 0 && (
        <span className="block wrap-anywhere text-muted-foreground">
          {count === 1
            ? gt`1 file is left out because it isn’t a web file: ${{ names }}`
            : gt`${{ count }} files are left out because they aren’t web files: ${{ names }}`}
        </span>
      )}
    </>
  );
}

/** Why the committed files cannot be opened as they are, and what to do about it. */
export function noWebBuildMessage(
  refusal: PlainSiteRefusal | undefined,
  gt: ReturnType<typeof useGT>,
) {
  const file = refusal?.file ?? "";
  switch (refusal?.reason as PlainSiteReason | undefined) {
    case "build":
      return gt`Your project has a build script, so its files can’t be opened as they are. Refresh, then choose the build command.`;
    case "case":
      return gt`${{ file }} has to be named ${{ expected: file.toLowerCase() }}, in small letters. Rename it and commit it, then refresh.`;
    case "reserved":
      return gt`Factory uses the name ${{ file }} for its own copy of the website. Rename that file or folder and commit it, then refresh.`;
    case "name":
      return gt`The name ${{ file }} has a backslash or characters that can’t be read as text. Rename it and commit it, then refresh.`;
    case "unread":
      return gt`Git couldn’t list the committed files of this project, so Factory doesn’t know yet how to open it. Check that “git status” works in the project folder, then refresh.`;
    case "package":
      return gt`Your project has a package.json without a build script. Add a “build” script to it, or remove the file if the page works without it. Commit the change, then refresh.`;
    case "server":
      return gt`${{ file }} needs a program on the web server. Factory can only check pages that work without one.`;
    case "source":
      return gt`${{ file }} has to be built first. Add a build script to package.json or a build.mjs file, commit it, then refresh.`;
    case "folder":
      return gt`The start page is in the folder ${{ file }}. Without a build step, index.html has to be at the top of the project. Move the website there and commit it, then refresh.`;
    case "link":
      return gt`${{ file }} is a link or a submodule. Commit the files themselves, then refresh.`;
    case "clash":
      return gt`Two committed names differ only in upper and lower case or in how an accent is stored: ${{ file }}. Rename one of them and commit it, then refresh.`;
    case "large":
      return gt`The website has more than 4,096 files or 128 MB. Without a build step, that is more than the browser check can keep.`;
    case "missing":
    default:
      return gt`Add a build script to package.json, a build.mjs file or an index.html file at the top of the project. Commit it, then refresh.`;
  }
}

/** For a project that is checked without a build step but no longer works that way. */
export function PlainWebsiteProblem({ refusal }: { refusal: PlainSiteRefusal | undefined }) {
  const gt = useGT();
  return refusal ? (
    <span className="basis-full">
      {refusal.reason === "unread"
        ? null
        : gt`The browser check can no longer open this project without a build step.`}{" "}
      {noWebBuildMessage(refusal, gt)}
    </span>
  ) : null;
}
