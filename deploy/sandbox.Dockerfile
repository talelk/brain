# The tool sandbox image: where a workspace tool's run.sh runs. The pack tools state what they need of it (packs/README.md, "Script
# tools"): bash, python3 and curl. git is there because a tool may read the working copy, which is mounted read-only at /work.
# poppler-utils gives doc.extract its pdftotext and pdftoppm; tesseract-ocr with the English, French and Arabic data and its orientation data
# reads images and scanned pages for it, with no network (docs/model.md, "Images and scanned pages"). Pillow comes with python-pptx and matplotlib below.
# The deliverable tools write into /out (the launcher mounts it read-write for a tool run): pandoc and LibreOffice (Writer, Impress and
# Calc, headless, no Java) turn Markdown into docx, pdf and html for doc.build, draw the pages for doc.pages and work out the formulas for
# sheet.calc; Carlito has the widths of Calibri, so deck.build measures and doc.pages draws a text as PowerPoint will; python-docx, python-pptx and openpyxl (sheet.build) and
# matplotlib with arabic-reshaper and python-bidi (chart.make) are pinned, and pandas, with which figures.prove runs an analysis again; the Noto fonts (Latin and Arabic) make Arabic text render.
# chromium and playwright (python, no bundled browser) give web.render a headless browser for pages that build themselves with JavaScript.
# The launcher runs it once per call with a read-only root, no capabilities, resource limits, the tool's files at /tools and a network
# only through the egress proxy; nothing here may assume more.
# Build from the repository root: docker build -f deploy/sandbox.Dockerfile -t brain-sandbox-tool .
FROM python:3.12-slim@sha256:191083cdf6c7bda8c76158983163ead5d5cf7b77cf3033e805bb0f5296f51b4b
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git poppler-utils \
    tesseract-ocr tesseract-ocr-eng tesseract-ocr-fra tesseract-ocr-ara tesseract-ocr-osd \
    pandoc libreoffice-writer libreoffice-impress libreoffice-calc fonts-noto-core fonts-dejavu-core fonts-crosextra-carlito chromium \
 && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir python-docx==1.1.2 python-pptx==1.0.2 openpyxl==3.1.5 matplotlib==3.10.0 pandas==3.1.2 arabic-reshaper==3.0.0 python-bidi==0.6.3 playwright==1.65.2
# The fonts of an office that are not free are drawn with a plain sans of the image, not with the first serif it finds.
RUN printf '%s\n' '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd"><fontconfig>' > /etc/fonts/local.conf \
 && for name in Aptos "Aptos Display" "Aptos Narrow" "Segoe UI" "Open Sans" Montserrat Poppins Lato Roboto Inter Verdana Tahoma "Century Gothic" "Trebuchet MS"; do \
      printf '<alias binding="same"><family>%s</family><accept><family>Noto Sans</family></accept></alias>\n' "$name" >> /etc/fonts/local.conf; done \
 && echo '</fontconfig>' >> /etc/fonts/local.conf && fc-cache -f && fc-match Aptos | grep -q NotoSans
WORKDIR /tmp
CMD ["sleep", "infinity"]
