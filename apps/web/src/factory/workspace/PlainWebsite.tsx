import {
  PLAIN_SITE,
  type FactoryRolesListProjectMembersResult,
  type PlainSiteRefusal,
} from "@t3tools/contracts";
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
      {gt`No build step. Factory opens index.html as it is.`}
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

/** Why no browser check can be offered yet, and what to do about it. */
export function noWebBuildMessage(
  refusal: PlainSiteRefusal | undefined,
  gt: ReturnType<typeof useGT>,
) {
  const file = refusal?.file ?? "";
  switch (refusal?.reason) {
    case "package":
      return gt`Your project has a package.json without a build script. Add a “build” script to it, or remove the file if the page works without it. Commit the change, then refresh.`;
    case "server":
      return gt`${{ file }} needs a program on the web server. Factory can only check pages that work without one.`;
    case "source":
      return gt`${{ file }} has to be built first. Add a build script to package.json or a build.mjs file, commit it, then refresh.`;
    case "folder":
      return gt`The start page is in the folder ${{ file }}. Without a build step, index.html has to be at the top of the project. Move the website there and commit it, then refresh.`;
    case "missing":
      return gt`Add a build script to package.json, a build.mjs file or an index.html file at the top of the project. Commit it, then refresh.`;
    case "link":
      return gt`${{ file }} is a link or a submodule. Commit the files themselves, then refresh.`;
    case "clash":
      return gt`Two committed names differ only in upper and lower case or in how an accent is stored: ${{ file }}. Rename one of them and commit it, then refresh.`;
    case "large":
      return gt`The website has more than 4,096 files or 128 MB. Without a build step, that is more than the browser check can keep.`;
    default:
      return gt`Add a build script to package.json or a build.mjs file at the project root, then refresh.`;
  }
}
