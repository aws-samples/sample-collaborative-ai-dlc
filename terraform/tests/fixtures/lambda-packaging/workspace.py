import json
import os
import shutil
import sys

query = json.load(sys.stdin)
if query["clean"] == "true":
    shutil.rmtree("builds/lambda-packaging", ignore_errors=True)
    # A fresh checkout has no build output inside the source directories.
    shutil.rmtree(os.path.join(os.path.dirname(__file__), "src/bundled/.build"), ignore_errors=True)
print(json.dumps({"epoch": query["epoch"]}))
