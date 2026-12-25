"""Zip one file as prepared.tar, like the release artifact that a resume downloads."""

import sys
import zipfile

destination, source = sys.argv[1:]
with zipfile.ZipFile(destination, "w") as archive:
    archive.write(source, "prepared.tar")
