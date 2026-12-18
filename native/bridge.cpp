// Puente WebAssembly hacia qpdf (C++) y jpegli (libjpeg), el mismo que usa la app de iOS
// (PDFFacil/Native/PDFNative.mm), expuesto a JavaScript con embind.
#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <algorithm>
#include <cmath>
#include <csetjmp>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <memory>
#include <string>
#include <vector>

#include <qpdf/Buffer.hh>
#include <qpdf/Pl_Flate.hh>
#include <qpdf/QPDF.hh>
#include <qpdf/QPDFObjectHandle.hh>
#include <qpdf/QPDFPageDocumentHelper.hh>
#include <qpdf/QPDFPageObjectHelper.hh>
#include <qpdf/QPDFWriter.hh>

#include <jpeglib.h>

using emscripten::val;

namespace {

val toUint8Array(const unsigned char* data, size_t size) {
    val view(emscripten::typed_memory_view(size, data));
    val out = val::global("Uint8Array").new_(size);
    out.call<void>("set", view);
    return out;
}

std::vector<uint8_t> fromJS(const val& array) {
    return emscripten::convertJSArrayToNumberVector<uint8_t>(array);
}

// Color: 0 = RGB, 1 = gris, 2 = no soportado (CMYK, Indexed, Lab…: se dejan intactas).
// Codificación: 0 = DCT (JPEG), 1 = genérica (Flate/LZW/… que qpdf decodifica), 2 = no soportada.
std::string singleFilter(QPDFObjectHandle dict) {
    QPDFObjectHandle f = dict.getKey("/Filter");
    if (f.isName()) return f.getName();
    if (f.isArray() && f.getArrayNItems() == 1 && f.getArrayItem(0).isName()) return f.getArrayItem(0).getName();
    if (f.isArray() && f.getArrayNItems() == 0) return "";
    if (f.isNull()) return "";
    return "?";
}

bool isGenericFilter(const std::string& f) {
    return f.empty() || f == "/FlateDecode" || f == "/LZWDecode" || f == "/ASCIIHexDecode" ||
           f == "/ASCII85Decode" || f == "/RunLengthDecode";
}

int colorOf(QPDFObjectHandle cs) {
    if (cs.isName()) {
        std::string n = cs.getName();
        if (n == "/DeviceRGB") return 0;
        if (n == "/DeviceGray") return 1;
        return 2;
    }
    if (cs.isArray() && cs.getArrayNItems() >= 2 && cs.getArrayItem(0).isName()) {
        std::string family = cs.getArrayItem(0).getName();
        if (family == "/ICCBased" && cs.getArrayItem(1).isStream()) {
            QPDFObjectHandle n = cs.getArrayItem(1).getDict().getKey("/N");
            if (n.isInteger()) {
                if (n.getIntValueAsInt() == 3) return 0;
                if (n.getIntValueAsInt() == 1) return 1;
            }
        }
        if (family == "/CalRGB") return 0;
        if (family == "/CalGray") return 1;
    }
    return 2;
}

struct ErrorManager {
    jpeg_error_mgr pub;
    jmp_buf jump;
};

void onJpegError(j_common_ptr cinfo) {
    auto* err = reinterpret_cast<ErrorManager*>(cinfo->err);
    longjmp(err->jump, 1);
}

void silentMessage(j_common_ptr) {}

}  // namespace

// ---- JPEG ---------------------------------------------------------------------

/// Codifica con jpegli. `pixels`: RGB (3 bytes) o gris (1 byte) por píxel, filas contiguas.
/// Devuelve null si falla.
val jpegEncode(val pixelsJS, int width, int height, int components, double quality, bool chroma444) {
    if (width <= 0 || height <= 0 || (components != 1 && components != 3)) return val::null();
    std::vector<uint8_t> pixels = fromJS(pixelsJS);
    if (pixels.size() < static_cast<size_t>(width) * height * components) return val::null();

    jpeg_compress_struct cinfo;
    ErrorManager err;
    cinfo.err = jpeg_std_error(&err.pub);
    err.pub.error_exit = onJpegError;
    err.pub.output_message = silentMessage;
    unsigned char* out = nullptr;
    unsigned long outSize = 0;
    if (setjmp(err.jump)) {
        jpeg_destroy_compress(&cinfo);
        if (out) free(out);
        return val::null();
    }
    jpeg_create_compress(&cinfo);
    jpeg_mem_dest(&cinfo, &out, &outSize);
    cinfo.image_width = static_cast<JDIMENSION>(width);
    cinfo.image_height = static_cast<JDIMENSION>(height);
    cinfo.input_components = components;
    cinfo.in_color_space = components == 3 ? JCS_RGB : JCS_GRAYSCALE;
    jpeg_set_defaults(&cinfo);
    int q = static_cast<int>(std::lround(std::min(1.0, std::max(0.01, quality)) * 100));
    jpeg_set_quality(&cinfo, q, TRUE);
    cinfo.optimize_coding = TRUE;
    if (components == 3) {
        int factor = chroma444 ? 1 : 2;
        cinfo.comp_info[0].h_samp_factor = factor;
        cinfo.comp_info[0].v_samp_factor = factor;
        cinfo.comp_info[1].h_samp_factor = cinfo.comp_info[1].v_samp_factor = 1;
        cinfo.comp_info[2].h_samp_factor = cinfo.comp_info[2].v_samp_factor = 1;
    }
    jpeg_start_compress(&cinfo, TRUE);
    const size_t stride = static_cast<size_t>(width) * components;
    while (cinfo.next_scanline < cinfo.image_height) {
        JSAMPROW row = pixels.data() + cinfo.next_scanline * stride;
        jpeg_write_scanlines(&cinfo, &row, 1);
    }
    jpeg_finish_compress(&cinfo);
    jpeg_destroy_compress(&cinfo);
    val result = toUint8Array(out, outSize);
    free(out);
    return result;
}

/// Decodifica un JPEG a RGB (3 bytes por píxel) o gris (1 byte), según `wantGray`.
/// Devuelve { width, height, components, pixels } o null.
val jpegDecode(val jpegJS, bool wantGray) {
    std::vector<uint8_t> jpeg = fromJS(jpegJS);
    if (jpeg.empty()) return val::null();
    jpeg_decompress_struct cinfo;
    ErrorManager err;
    cinfo.err = jpeg_std_error(&err.pub);
    err.pub.error_exit = onJpegError;
    err.pub.output_message = silentMessage;
    std::vector<uint8_t> pixels;
    if (setjmp(err.jump)) {
        jpeg_destroy_decompress(&cinfo);
        return val::null();
    }
    jpeg_create_decompress(&cinfo);
    jpeg_mem_src(&cinfo, jpeg.data(), jpeg.size());
    if (jpeg_read_header(&cinfo, TRUE) != JPEG_HEADER_OK) {
        jpeg_destroy_decompress(&cinfo);
        return val::null();
    }
    cinfo.out_color_space = wantGray ? JCS_GRAYSCALE : JCS_RGB;
    jpeg_start_decompress(&cinfo);
    const int w = cinfo.output_width, h = cinfo.output_height, c = cinfo.output_components;
    pixels.resize(static_cast<size_t>(w) * h * c);
    while (cinfo.output_scanline < cinfo.output_height) {
        JSAMPROW row = pixels.data() + static_cast<size_t>(cinfo.output_scanline) * w * c;
        jpeg_read_scanlines(&cinfo, &row, 1);
    }
    jpeg_finish_decompress(&cinfo);
    jpeg_destroy_decompress(&cinfo);
    val out = val::object();
    out.set("width", w);
    out.set("height", h);
    out.set("components", c);
    out.set("pixels", toUint8Array(pixels.data(), pixels.size()));
    return out;
}


// ---- Calidad (SSIM) -------------------------------------------------------------
// Mismo cálculo que src/engine/image.ts (planes + ssim), en C++ porque es lo que más tiempo
// lleva al analizar cada página.

namespace {

struct AxisWeights {
    std::vector<int> starts, counts, offsets;
    std::vector<float> weights;
};

/// Promedio por área al achicar, bilineal con centros alineados al agrandar.
AxisWeights axisWeights(int len, int n) {
    AxisWeights a;
    a.starts.resize(n); a.counts.resize(n); a.offsets.resize(n);
    const double s = double(len) / n;
    for (int i = 0; i < n; i++) {
        a.offsets[i] = int(a.weights.size());
        if (n < len) {
            double lo = i * s, hi = (i + 1) * s;
            int i0 = int(std::floor(lo)), i1 = std::min(len, int(std::ceil(hi)));
            a.starts[i] = i0; a.counts[i] = i1 - i0;
            for (int k = i0; k < i1; k++) a.weights.push_back(float((std::min(hi, double(k + 1)) - std::max(lo, double(k))) / s));
        } else {
            double x = (i + 0.5) * s - 0.5;
            if (x < 0) x = 0;
            if (x > len - 1) x = len - 1;
            int i0 = int(std::floor(x)), i1 = std::min(len - 1, i0 + 1);
            float f = float(x - i0);
            a.starts[i] = i0;
            if (i1 == i0) { a.counts[i] = 1; a.weights.push_back(1); }
            else { a.counts[i] = 2; a.weights.push_back(1 - f); a.weights.push_back(f); }
        }
    }
    return a;
}

inline uint8_t clampByte(float v) { return v <= 0 ? 0 : v >= 255 ? 255 : uint8_t(v); }

/// Reescala RGB (3 bytes por píxel) a w2×h2.
std::vector<uint8_t> resizeRGB(const uint8_t* src, int w, int h, int w2, int h2) {
    std::vector<uint8_t> horiz;
    const uint8_t* cur = src;
    if (w2 != w) {
        AxisWeights a = axisWeights(w, w2);
        horiz.resize(size_t(w2) * h * 3);
        for (int y = 0; y < h; y++) {
            const uint8_t* row = src + size_t(y) * w * 3;
            uint8_t* out = horiz.data() + size_t(y) * w2 * 3;
            for (int i = 0; i < w2; i++) {
                float r = 0.5f, g = 0.5f, b = 0.5f;
                const float* wt = a.weights.data() + a.offsets[i];
                const uint8_t* p = row + a.starts[i] * 3;
                for (int k = 0; k < a.counts[i]; k++, p += 3) { r += p[0] * wt[k]; g += p[1] * wt[k]; b += p[2] * wt[k]; }
                out[i * 3] = clampByte(r); out[i * 3 + 1] = clampByte(g); out[i * 3 + 2] = clampByte(b);
            }
        }
        cur = horiz.data();
    }
    if (h2 == h) return w2 != w ? horiz : std::vector<uint8_t>(src, src + size_t(w) * h * 3);
    AxisWeights a = axisWeights(h, h2);
    const int rowLen = w2 * 3;
    std::vector<uint8_t> out(size_t(rowLen) * h2);
    std::vector<float> acc(rowLen);
    for (int i = 0; i < h2; i++) {
        std::fill(acc.begin(), acc.end(), 0.5f);
        for (int k = 0; k < a.counts[i]; k++) {
            float wt = a.weights[a.offsets[i] + k];
            const uint8_t* row = cur + size_t(a.starts[i] + k) * rowLen;
            for (int j = 0; j < rowLen; j++) acc[j] += row[j] * wt;
        }
        uint8_t* o = out.data() + size_t(i) * rowLen;
        for (int j = 0; j < rowLen; j++) o[j] = clampByte(acc[j]);
    }
    return out;
}

struct Planes {
    int width = 0, height = 0, cw = 0, ch = 0;
    std::vector<uint8_t> y, cb, cr;
};

Planes makePlanes(const uint8_t* rgb, int width, int height) {
    Planes p;
    p.width = width; p.height = height;
    p.cw = std::max(1, width / 2); p.ch = std::max(1, height / 2);
    p.y.resize(size_t(width) * height);
    const size_t nc = size_t(p.cw) * p.ch;
    std::vector<int> cbAcc(nc), crAcc(nc), cnt(nc);
    for (int j = 0; j < height; j++) {
        const int cj = std::min(j >> 1, p.ch - 1);
        for (int i = 0; i < width; i++) {
            const uint8_t* q = rgb + (size_t(j) * width + i) * 3;
            const int r = q[0], g = q[1], b = q[2];
            p.y[size_t(j) * width + i] = uint8_t((77 * r + 150 * g + 29 * b) >> 8);
            const size_t ci = size_t(cj) * p.cw + std::min(i >> 1, p.cw - 1);
            cbAcc[ci] += 128 + ((-43 * r - 85 * g + 128 * b) >> 8);
            crAcc[ci] += 128 + ((128 * r - 107 * g - 21 * b) >> 8);
            cnt[ci]++;
        }
    }
    p.cb.resize(nc); p.cr.resize(nc);
    for (size_t i = 0; i < nc; i++) {
        int d = std::max(cnt[i], 1);
        p.cb[i] = uint8_t(std::clamp(cbAcc[i] / d, 0, 255));
        p.cr[i] = uint8_t(std::clamp(crAcc[i] / d, 0, 255));
    }
    return p;
}

/// SSIM de un canal con ventanas de 8×8 y paso 4 (sumas por celdas de 4×4).
double ssimChannel(const std::vector<uint8_t>& x, const std::vector<uint8_t>& y, int width, int height) {
    const int cwN = width / 4, chN = height / 4;
    if (cwN < 2 || chN < 2) return x == y ? 1 : 0;
    const size_t cells = size_t(cwN) * chN;
    std::vector<float> sx(cells), sy(cells), sxx(cells), syy(cells), sxy(cells);
    for (int cj = 0; cj < chN; cj++) {
        for (int ci = 0; ci < cwN; ci++) {
            int a = 0, b = 0, aa = 0, bb = 0, ab = 0;
            for (int j = cj * 4; j < cj * 4 + 4; j++) {
                const uint8_t* px = x.data() + size_t(j) * width + ci * 4;
                const uint8_t* py = y.data() + size_t(j) * width + ci * 4;
                for (int i = 0; i < 4; i++) {
                    int u = px[i], v = py[i];
                    a += u; b += v; aa += u * u; bb += v * v; ab += u * v;
                }
            }
            size_t k = size_t(cj) * cwN + ci;
            sx[k] = float(a); sy[k] = float(b); sxx[k] = float(aa); syy[k] = float(bb); sxy[k] = float(ab);
        }
    }
    const double c1 = 6.5025, c2 = 58.5225, n = 64;
    double total = 0;
    long count = 0;
    for (int cj = 0; cj < chN - 1; cj++) {
        for (int ci = 0; ci < cwN - 1; ci++) {
            size_t k = size_t(cj) * cwN + ci, k2 = k + cwN;
            double a = double(sx[k]) + sx[k + 1] + sx[k2] + sx[k2 + 1];
            double b = double(sy[k]) + sy[k + 1] + sy[k2] + sy[k2 + 1];
            double aa = double(sxx[k]) + sxx[k + 1] + sxx[k2] + sxx[k2 + 1];
            double bb = double(syy[k]) + syy[k + 1] + syy[k2] + syy[k2 + 1];
            double ab = double(sxy[k]) + sxy[k + 1] + sxy[k2] + sxy[k2 + 1];
            double mx = a / n, my = b / n;
            double vx = std::max(0.0, aa / n - mx * mx), vy = std::max(0.0, bb / n - my * my), cov = ab / n - mx * my;
            total += ((2 * mx * my + c1) * (2 * cov + c2)) / ((mx * mx + my * my + c1) * (vx + vy + c2));
            count++;
        }
    }
    return total / double(std::max(count, 1L));
}

double ssimPlanes(const Planes& a, const Planes& b) {
    return 0.8 * ssimChannel(a.y, b.y, a.width, a.height) + 0.1 * ssimChannel(a.cb, b.cb, a.cw, a.ch) +
           0.1 * ssimChannel(a.cr, b.cr, a.cw, a.ch);
}

/// Decodifica un JPEG a RGB. Vacío si falla.
std::vector<uint8_t> decodeRGB(const std::vector<uint8_t>& jpeg, int& w, int& h) {
    std::vector<uint8_t> pixels;
    jpeg_decompress_struct cinfo;
    ErrorManager err;
    cinfo.err = jpeg_std_error(&err.pub);
    err.pub.error_exit = onJpegError;
    err.pub.output_message = silentMessage;
    if (setjmp(err.jump)) {
        jpeg_destroy_decompress(&cinfo);
        return {};
    }
    jpeg_create_decompress(&cinfo);
    jpeg_mem_src(&cinfo, jpeg.data(), jpeg.size());
    jpeg_read_header(&cinfo, TRUE);
    cinfo.out_color_space = JCS_RGB;
    jpeg_start_decompress(&cinfo);
    w = cinfo.output_width; h = cinfo.output_height;
    pixels.resize(size_t(w) * h * 3);
    while (cinfo.output_scanline < cinfo.output_height) {
        JSAMPROW row = pixels.data() + size_t(cinfo.output_scanline) * w * 3;
        jpeg_read_scanlines(&cinfo, &row, 1);
    }
    jpeg_finish_decompress(&cinfo);
    jpeg_destroy_decompress(&cinfo);
    return pixels;
}

}  // namespace

/// Reescala RGB (mismo método que la medida de calidad: área al achicar, bilineal al agrandar).
val resizeRGBJS(val rgbJS, int w, int h, int w2, int h2) {
    std::vector<uint8_t> rgb = fromJS(rgbJS);
    if (rgb.size() < size_t(w) * h * 3 || w2 <= 0 || h2 <= 0) return val::null();
    std::vector<uint8_t> out = resizeRGB(rgb.data(), w, h, w2, h2);
    return toUint8Array(out.data(), out.size());
}

/// Planos de referencia de una página (se calculan una vez y se comparan muchas veces).
class RefPlanes {
  public:
    RefPlanes(val rgbJS, int width, int height) {
        std::vector<uint8_t> rgb = fromJS(rgbJS);
        planes_ = makePlanes(rgb.data(), width, height);
    }
    int width() const { return planes_.width; }
    int height() const { return planes_.height; }

    /// SSIM contra un JPEG (se decodifica y se lleva al tamaño de la referencia). -1 si falla.
    double ssimJPEG(val jpegJS) const {
        int w = 0, h = 0;
        std::vector<uint8_t> rgb = decodeRGB(fromJS(jpegJS), w, h);
        if (rgb.empty()) return -1;
        return compare(rgb.data(), w, h);
    }

    /// SSIM contra una imagen RGB de cualquier tamaño.
    double ssimRGB(val rgbJS, int w, int h) const {
        std::vector<uint8_t> rgb = fromJS(rgbJS);
        if (rgb.size() < size_t(w) * h * 3) return -1;
        return compare(rgb.data(), w, h);
    }

  private:
    double compare(const uint8_t* rgb, int w, int h) const {
        if (w == planes_.width && h == planes_.height) return ssimPlanes(planes_, makePlanes(rgb, w, h));
        std::vector<uint8_t> scaled = resizeRGB(rgb, w, h, planes_.width, planes_.height);
        return ssimPlanes(planes_, makePlanes(scaled.data(), planes_.width, planes_.height));
    }
    Planes planes_;
};

// ---- qpdf ---------------------------------------------------------------------

/// Documento abierto con qpdf.
class QPDFDoc {
  public:
    explicit QPDFDoc(val data) {
        try {
            std::vector<uint8_t> bytes = fromJS(data);
            bytes_.assign(reinterpret_cast<const char*>(bytes.data()), bytes.size());
            qpdf_ = std::make_shared<QPDF>();
            qpdf_->setSuppressWarnings(true);
            qpdf_->setAttemptRecovery(true);
            qpdf_->processMemoryFile("input.pdf", bytes_.data(), bytes_.size());
            if (qpdf_->isEncrypted()) {  // con contraseña o restricciones: no se reescribe
                encrypted_ = true;
                return;
            }
            QPDFPageDocumentHelper pages(*qpdf_);
            auto all = pages.getAllPages();
            pageCount_ = static_cast<int>(all.size());
            std::map<std::pair<int, int>, size_t> index;
            for (auto& page : all) {
                QPDFObjectHandle::Rectangle box = page.getMediaBox().getArrayAsRectangle();
                double pw = std::abs(box.urx - box.llx), ph = std::abs(box.ury - box.lly);
                page.forEachImage(true, [&](QPDFObjectHandle& obj, QPDFObjectHandle&, std::string const&) {
                    QPDFObjGen og = obj.getObjGen();
                    auto key = std::make_pair(og.getObj(), og.getGen());
                    auto it = index.find(key);
                    if (it == index.end()) {
                        Image info;
                        info.id = og.getObj();
                        info.gen = og.getGen();
                        QPDFObjectHandle d = obj.getDict();
                        info.width = d.getKey("/Width").isInteger() ? d.getKey("/Width").getIntValueAsInt() : 0;
                        info.height = d.getKey("/Height").isInteger() ? d.getKey("/Height").getIntValueAsInt() : 0;
                        info.bpc = d.getKey("/BitsPerComponent").isInteger()
                            ? d.getKey("/BitsPerComponent").getIntValueAsInt() : 0;
                        info.color = colorOf(d.getKey("/ColorSpace"));
                        std::string filter = singleFilter(d);
                        if (filter == "/DCTDecode") info.encoding = 0;
                        else if (isGenericFilter(filter) && info.bpc == 8) info.encoding = 1;
                        else info.encoding = 2;
                        bool imageMask = d.getKey("/ImageMask").isBool() && d.getKey("/ImageMask").getBoolValue();
                        info.skip = imageMask || d.hasKey("/Decode") || info.width <= 0 || info.height <= 0 ||
                                    info.color == 2 || info.encoding == 2;
                        info.streamLength = d.getKey("/Length").isInteger() ? d.getKey("/Length").getIntValueAsInt() : 0;
                        index[key] = images_.size();
                        images_.push_back(info);
                        objects_[key] = obj;
                        it = index.find(key);
                    }
                    Image& info = images_[it->second];
                    info.pageWidth = std::max(info.pageWidth, pw);
                    info.pageHeight = std::max(info.pageHeight, ph);
                });
            }
            ok_ = true;
        } catch (std::exception&) {
            ok_ = false;
        }
    }

    bool ok() const { return ok_; }
    bool encrypted() const { return encrypted_; }
    int pageCount() const { return pageCount_; }

    val images() const {
        val arr = val::array();
        for (const Image& i : images_) {
            val o = val::object();
            o.set("id", i.id);
            o.set("gen", i.gen);
            o.set("width", i.width);
            o.set("height", i.height);
            o.set("bitsPerComponent", i.bpc);
            o.set("color", i.color);
            o.set("encoding", i.encoding);
            o.set("skip", i.skip);
            o.set("streamLength", i.streamLength);
            o.set("pageWidth", i.pageWidth);
            o.set("pageHeight", i.pageHeight);
            arr.call<void>("push", o);
        }
        return arr;
    }

    /// Bytes del stream tal como están en el archivo (para JPEG: el JPEG en sí).
    val rawStream(int id, int gen) {
        QPDFObjectHandle* obj = find(id, gen);
        if (!obj) return val::null();
        try {
            auto buf = obj->getRawStreamData();
            return toUint8Array(buf->getBuffer(), buf->getSize());
        } catch (std::exception&) {
            return val::null();
        }
    }

    /// Muestras decodificadas (8 bits por componente) para imágenes con filtro genérico.
    val decodedSamples(int id, int gen) {
        QPDFObjectHandle* obj = find(id, gen);
        if (!obj) return val::null();
        try {
            auto buf = obj->getStreamData(qpdf_dl_generalized);
            return toUint8Array(buf->getBuffer(), buf->getSize());
        } catch (std::exception&) {
            return val::null();
        }
    }

    /// Reemplaza la imagen por un JPEG (mantiene su espacio de color original).
    bool replaceImage(int id, int gen, val jpegJS, int width, int height) {
        QPDFObjectHandle* obj = find(id, gen);
        if (!obj) return false;
        try {
            std::vector<uint8_t> jpeg = fromJS(jpegJS);
            std::string bytes(reinterpret_cast<const char*>(jpeg.data()), jpeg.size());
            obj->replaceStreamData(bytes, QPDFObjectHandle::newName("/DCTDecode"), QPDFObjectHandle::newNull());
            QPDFObjectHandle d = obj->getDict();
            d.replaceKey("/Width", QPDFObjectHandle::newInteger(width));
            d.replaceKey("/Height", QPDFObjectHandle::newInteger(height));
            d.replaceKey("/BitsPerComponent", QPDFObjectHandle::newInteger(8));
            d.removeKey("/DecodeParms");
            return true;
        } catch (std::exception&) {
            return false;
        }
    }

    /// PDF compacto: object streams, Flate recomprimido al máximo, sin objetos huérfanos.
    val writeCompact() {
        try {
            Pl_Flate::setCompressionLevel(9);
            QPDFWriter w(*qpdf_);
            w.setOutputMemory();
            w.setObjectStreamMode(qpdf_o_generate);
            w.setCompressStreams(true);
            w.setDecodeLevel(qpdf_dl_generalized);
            w.setRecompressFlate(true);
            w.write();
            auto buf = w.getBufferSharedPointer();
            return toUint8Array(buf->getBuffer(), buf->getSize());
        } catch (std::exception&) {
            return val::null();
        }
    }

  private:
    struct Image {
        int id = 0, gen = 0, width = 0, height = 0, bpc = 0, color = 2, encoding = 2;
        bool skip = true;
        int streamLength = 0;
        double pageWidth = 0, pageHeight = 0;
    };

    QPDFObjectHandle* find(int id, int gen) {
        auto it = objects_.find({id, gen});
        return it == objects_.end() ? nullptr : &it->second;
    }

    std::shared_ptr<QPDF> qpdf_;
    std::string bytes_;  // qpdf lee desde esta memoria: debe vivir tanto como el documento
    std::map<std::pair<int, int>, QPDFObjectHandle> objects_;
    std::vector<Image> images_;
    int pageCount_ = 0;
    bool ok_ = false;
    bool encrypted_ = false;
};

/// Cuenta las páginas con qpdf (para verificar un PDF armado). -1 si no se puede leer.
int qpdfPageCount(val data) {
    try {
        std::vector<uint8_t> bytes = fromJS(data);
        QPDF q;
        q.setSuppressWarnings(true);
        q.processMemoryFile("check.pdf", reinterpret_cast<const char*>(bytes.data()), bytes.size());
        return static_cast<int>(QPDFPageDocumentHelper(q).getAllPages().size());
    } catch (std::exception&) {
        return -1;
    }
}

EMSCRIPTEN_BINDINGS(pdffacil) {
    emscripten::function("jpegEncode", &jpegEncode);
    emscripten::function("jpegDecode", &jpegDecode);
    emscripten::function("qpdfPageCount", &qpdfPageCount);
    emscripten::function("resizeRGB", &resizeRGBJS);
    emscripten::class_<RefPlanes>("RefPlanes")
        .constructor<val, int, int>()
        .function("width", &RefPlanes::width)
        .function("height", &RefPlanes::height)
        .function("ssimJPEG", &RefPlanes::ssimJPEG)
        .function("ssimRGB", &RefPlanes::ssimRGB);
    emscripten::class_<QPDFDoc>("QPDFDoc")
        .constructor<val>()
        .function("ok", &QPDFDoc::ok)
        .function("encrypted", &QPDFDoc::encrypted)
        .function("pageCount", &QPDFDoc::pageCount)
        .function("images", &QPDFDoc::images)
        .function("rawStream", &QPDFDoc::rawStream)
        .function("decodedSamples", &QPDFDoc::decodedSamples)
        .function("replaceImage", &QPDFDoc::replaceImage)
        .function("writeCompact", &QPDFDoc::writeCompact);
}
