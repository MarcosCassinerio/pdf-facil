# PDF Fácil (web)

Versión web instalable (PWA) de PDF Fácil: comprimir un PDF a un tamaño máximo y unir PDFs.
Funciona en iPhone y Android, sin cuenta de desarrollador y sin internet una vez instalada.
Los PDF nunca salen del dispositivo: todo se procesa en el navegador.

Usa el mismo motor que la app de iOS:

- **qpdf 12.4.2 y jpegli**, las mismas fuentes que `../PDFFacil/Vendor`, compiladas a
  WebAssembly (`native/bridge.cpp`, que es el port de `PDFFacil/Native/PDFNative.mm`).
- **El planificador de compresión**, pasado a TypeScript (`src/engine/`) desde
  `Compressor.swift`, `RasterPlanner.swift`, `MRCEncoder.swift`, `ImageCodec.swift` y
  `NativeStages.swift`.
- **PDF.js** reemplaza a PDFKit para dibujar las páginas, y **pdf-lib** arma los PDF y los une.

## Comandos

```bash
npm install
native/build-wasm.sh      # solo si cambia bridge.cpp o las fuentes (necesita brew install emscripten)
npm run dev               # http://localhost:5173
npm run build             # dist/ listo para publicar (cualquier hosting estático con HTTPS)
```

## Instalar en el teléfono

Publicada en **https://marcoscassinerio.github.io/pdf-facil/**: cada push a `main` la vuelve a publicar
(`.github/workflows/pages.yml`).

- **iPhone (Safari):** abrir el enlace, tocar Compartir y después "Agregar a inicio".
- **Android (Chrome):** abrir el enlace y tocar "Instalar app".

## Diferencias con la app nativa

- **Recibir un PDF desde "Compartir" de otra app:** iOS no lo permite en apps web. Hay que
  abrir PDF Fácil y elegir el archivo.
- **Guardar:** el botón Compartir abre la hoja de iOS ("Guardar en Archivos", Mail, WhatsApp…).
  Guardar descarga el archivo a Archivos → Descargas.
- **Velocidad:** es más lenta que la app nativa (WebAssembly + PDF.js).
- **Dibujo de las páginas:** PDF.js puede dibujar algunas páginas apenas distinto que PDFKit.
