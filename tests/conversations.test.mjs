import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { makeTempDir } from "./helpers.mjs";
import { projectFor, companionTitle } from "../plugins/antigravity/scripts/lib/conversations.mjs";

test("project selection uses the closest canonical folder, never a name or a partial path", () => {
  const directory = makeTempDir();
  const root = fs.realpathSync.native(makeTempDir());
  const nested = path.join(root,"nested");
  fs.mkdirSync(nested);
  const add = (id, folder, git) => {
    const folderUri = pathToFileURL(folder).href;
    const resources = [git ? {gitFolder:{folderUri}} : {folderUri}];
    fs.writeFileSync(path.join(directory,id+".json"),JSON.stringify({id,projectResources:{resources}}));
  };
  add("outer",root,true);
  add("inner",nested,false);
  fs.writeFileSync(path.join(directory,"broken.json"),"{");
  assert.equal(projectFor(nested,directory),"inner");
  assert.equal(projectFor(path.join(root,"nested-other"),directory),"outer");
  assert.equal(projectFor(root+"-other",directory),undefined);
  add("another",nested,true);
  assert.equal(projectFor(nested,directory),undefined);
});
test("companion titles use a short single line and cannot inject terminal input", () => {
  assert.equal(companionTitle("  Check\nthis\x03\x1b\rtrace "),"Antigravity Companion Task: Check this trace");
  assert.equal(companionTitle("x".repeat(60)),"Antigravity Companion Task: "+"x".repeat(53)+"...");
  assert.equal(companionTitle(""),"Antigravity Companion Task");
});
