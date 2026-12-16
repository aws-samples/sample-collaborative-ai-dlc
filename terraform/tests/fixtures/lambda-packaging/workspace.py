import json
import os
import shutil
import sys

query = json.load(sys.stdin)
project = os.path.join(os.path.dirname(__file__), "project")
if query["clean"] == "true":
    # A fresh checkout has neither zips nor build output.
    shutil.rmtree("builds/lambda-packaging", ignore_errors=True)
    shutil.rmtree(os.path.join(project, "bundled/.build"), ignore_errors=True)
# The Lambda source of this run; a new version is a code change.
with open(os.path.join(project, "bundled/version.js"), "w") as source:
    source.write(f"export const version = {json.dumps(query['version'])};\n")
print(json.dumps({"project_root": project}))
