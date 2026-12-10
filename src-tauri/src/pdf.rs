//! Native PDF export and print commands (macOS).
//!
//! Export drives `WKWebView.printOperationWithPrintInfo` with a save-to-file
//! disposition, stamps page numbers by redrawing every page through a
//! CoreGraphics PDF context (real page content, not annotations), then renames
//! the temp file onto the destination.

#[cfg(target_os = "macos")]
use std::path::Path;

/// Paper dimensions in points, swapped for landscape.
fn paper_size(paper: &str, landscape: bool) -> Result<(f64, f64), String> {
    let (w, h) = match paper {
        "a4" => (595.0, 842.0),
        "letter" => (612.0, 792.0),
        other => return Err(format!("unsupported paper: {other}")),
    };
    Ok(if landscape { (h, w) } else { (w, h) })
}

/// Stamps, then renames `tmp` onto `dest`. Any failure removes `tmp` and
/// leaves `dest` untouched.
#[cfg(target_os = "macos")]
fn finish_export(tmp: &Path, dest: &Path, page_numbers: bool) -> Result<(), String> {
    let result = if page_numbers {
        stamp_page_numbers(tmp)
    } else {
        Ok(())
    }
    .and_then(|()| std::fs::rename(tmp, dest).map_err(|err| err.to_string()));
    if result.is_err() {
        let _ = std::fs::remove_file(tmp);
    }
    result
}

/// Draws the page number bottom centre on every page of `src`, in place.
/// 10 pt system font, mid-grey, 24 pt above the bottom edge.
#[cfg(target_os = "macos")]
fn stamp_page_numbers(src: &Path) -> Result<(), String> {
    use objc2_core_foundation::{
        CFAttributedString, CFDictionary, CFRetained, CFString, CFURLPathStyle, CGAffineTransform,
        CFURL,
    };
    use objc2_core_foundation::{CFStringBuiltInEncodings, CGPoint, CGRect, CGSize};
    use objc2_core_graphics::{
        CGColor, CGContext, CGPDFArray, CGPDFArrayRef, CGPDFBox, CGPDFContextClose,
        CGPDFContextCreateWithURL, CGPDFContextSetURLForRect, CGPDFDictionary, CGPDFDictionaryRef,
        CGPDFDocument, CGPDFPage, CGPDFString, CGPDFStringRef, CGRectApplyAffineTransform,
    };
    use std::ffi::{c_char, CStr};
    use std::ptr::NonNull;
    use objc2_core_text::{
        kCTFontAttributeName, kCTForegroundColorAttributeName, CTFont, CTFontUIFontType, CTLine,
    };

    fn key(name: &CStr) -> NonNull<c_char> {
        NonNull::from(name).cast()
    }

    /// `(url, rect)` for every `/Link` annotation on `page` with a `/URI` action.
    // ponytail: GoTo / named-destination links are skipped, so in-document
    // anchor links are lost when page numbers are on. Upgrade: resolve the
    // destination page and use CGPDFContextAddDestinationAtPoint /
    // CGPDFContextSetDestinationForRect.
    fn uri_links(page: &CGPDFPage) -> Vec<(CFRetained<CFURL>, CGRect)> {
        let mut links = Vec::new();
        let page_dict = CGPDFPage::dictionary(Some(page));
        let mut annots: CGPDFArrayRef = std::ptr::null_mut();
        // SAFETY: every out-pointer is a live local; CG returns borrowed
        // objects owned by the document, which outlives this call.
        unsafe {
            if !CGPDFDictionary::array(page_dict, key(c"Annots"), &mut annots) {
                return links;
            }
            for i in 0..CGPDFArray::count(annots) {
                let mut annot: CGPDFDictionaryRef = std::ptr::null_mut();
                let mut subtype: *const c_char = std::ptr::null();
                let mut action: CGPDFDictionaryRef = std::ptr::null_mut();
                let mut kind: *const c_char = std::ptr::null();
                let mut uri: CGPDFStringRef = std::ptr::null_mut();
                let mut rect: CGPDFArrayRef = std::ptr::null_mut();
                if !(CGPDFArray::dictionary(annots, i, &mut annot)
                    && CGPDFDictionary::name(annot, key(c"Subtype"), &mut subtype)
                    && CStr::from_ptr(subtype) == c"Link"
                    && CGPDFDictionary::dictionary(annot, key(c"A"), &mut action)
                    && CGPDFDictionary::name(action, key(c"S"), &mut kind)
                    && CStr::from_ptr(kind) == c"URI"
                    && CGPDFDictionary::string(action, key(c"URI"), &mut uri)
                    && CGPDFDictionary::array(annot, key(c"Rect"), &mut rect)
                    && CGPDFArray::count(rect) == 4)
                {
                    continue;
                }
                let mut v = [0.0; 4];
                if !(0..4).all(|j| CGPDFArray::number(rect, j, &mut v[j])) {
                    continue;
                }
                let Some(url) = CFURL::with_bytes(
                    None,
                    CGPDFString::byte_ptr(uri),
                    CGPDFString::length(uri) as isize,
                    CFStringBuiltInEncodings::EncodingUTF8.0,
                    None,
                ) else {
                    continue;
                };
                let origin = CGPoint::new(v[0].min(v[2]), v[1].min(v[3]));
                let size = CGSize::new((v[2] - v[0]).abs(), (v[3] - v[1]).abs());
                links.push((url, CGRect::new(origin, size)));
            }
        }
        links
    }

    fn cf_url(path: &Path) -> Result<CFRetained<CFURL>, String> {
        let text = path.to_str().ok_or_else(|| "non-UTF-8 path".to_string())?;
        CFURL::with_file_system_path(
            None,
            Some(&CFString::from_str(text)),
            CFURLPathStyle::CFURLPOSIXPathStyle,
            false,
        )
        .ok_or_else(|| format!("cannot build URL for {}", path.display()))
    }

    let src_url = cf_url(src)?;
    let doc = CGPDFDocument::with_url(Some(&src_url))
        .ok_or_else(|| format!("cannot read PDF {}", src.display()))?;
    let pages = CGPDFDocument::number_of_pages(Some(&doc));
    if pages == 0 {
        return Err("PDF has no pages".to_string());
    }

    let stamped = src.with_extension("stamped.pdf");
    let font = unsafe { CTFont::new_ui_font_for_language(CTFontUIFontType::System, 10.0, None) }
        .ok_or_else(|| "cannot create system font".to_string())?;
    let color = CGColor::new_generic_gray(0.45, 1.0);

    let write = || -> Result<(), String> {
        let stamped_url = cf_url(&stamped)?;
        let context =
            unsafe { CGPDFContextCreateWithURL(Some(&stamped_url), std::ptr::null(), None) }
                .ok_or_else(|| "cannot create PDF context".to_string())?;
        for number in 1..=pages {
            let page = CGPDFDocument::page(Some(&doc), number)
                .ok_or_else(|| format!("missing page {number}"))?;
            // Write the page upright at its displayed size: a /Rotate page
            // is drawn through its own rotation, so the number and links land
            // on the visual bottom edge.
            let source = CGPDFPage::box_rect(Some(&page), CGPDFBox::MediaBox);
            let quarter_turn = CGPDFPage::rotation_angle(Some(&page)).rem_euclid(180) == 90;
            let media = CGRect::new(
                CGPoint::new(0.0, 0.0),
                if quarter_turn {
                    CGSize::new(source.size.height, source.size.width)
                } else {
                    source.size
                },
            );
            let transform =
                CGPDFPage::drawing_transform(Some(&page), CGPDFBox::MediaBox, media, 0, true);
            unsafe { CGContext::begin_page(Some(&context), &media) };
            CGContext::save_g_state(Some(&context));
            CGContext::concat_ctm(Some(&context), transform);
            CGContext::draw_pdf_page(Some(&context), Some(&page));
            CGContext::restore_g_state(Some(&context));
            for (url, rect) in uri_links(&page) {
                let rect = CGRectApplyAffineTransform(rect, transform);
                CGPDFContextSetURLForRect(Some(&context), &url, rect);
            }

            let keys: [&CFString; 2] = [
                unsafe { kCTFontAttributeName },
                unsafe { kCTForegroundColorAttributeName },
            ];
            let values: [&objc2_core_foundation::CFType; 2] = [&font, &color];
            let attributes = CFDictionary::from_slices(&keys, &values);
            // Attribute dictionaries are heterogeneous, so erase the value type.
            let attributes = unsafe { CFRetained::cast_unchecked::<CFDictionary>(attributes) };
            let label = CFString::from_str(&number.to_string());
            let text = unsafe {
                CFAttributedString::new(None, Some(&label), Some(&attributes))
                    .ok_or_else(|| "cannot build attributed string".to_string())?
            };
            let line = unsafe { CTLine::with_attributed_string(&text) };
            let width = unsafe {
                CTLine::typographic_bounds(
                    &line,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
            // Page content may leave a non-identity text matrix behind.
            let identity = CGAffineTransform { a: 1.0, b: 0.0, c: 0.0, d: 1.0, tx: 0.0, ty: 0.0 };
            CGContext::set_text_matrix(Some(&context), identity);
            CGContext::set_text_position(
                Some(&context),
                media.origin.x + (media.size.width - width) / 2.0,
                media.origin.y + 24.0,
            );
            unsafe { CTLine::draw(&line, &context) };
            CGContext::end_page(Some(&context));
        }
        CGPDFContextClose(Some(&context));
        Ok(())
    };

    let result = write().and_then(|()| std::fs::rename(&stamped, src).map_err(|e| e.to_string()));
    if result.is_err() {
        let _ = std::fs::remove_file(&stamped);
    }
    result
}

#[cfg(target_os = "macos")]
mod mac {
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{define_class, sel, DefinedClass, MainThreadOnly};
    use objc2_app_kit::{
        NSPaperOrientation, NSPrintInfo, NSPrintJobDisposition, NSPrintJobSavingURL, NSPrintSaveJob,
    };
    use objc2::runtime::ProtocolObject;
    use objc2_foundation::{MainThreadMarker, NSCopying, NSObject, NSSize, NSString, NSURL};
    use objc2_web_kit::WKWebView;
    use std::cell::Cell;
    use std::ffi::c_void;
    use std::path::PathBuf;
    use std::sync::mpsc::Sender;

    define_class!(
        // SAFETY: superclass NSObject has no subclassing requirements and this
        // class does not implement Drop.
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "MdReaderPrintDelegate"]
        #[ivars = Cell<Option<Sender<bool>>>]
        struct PrintDelegate;

        impl PrintDelegate {
            #[unsafe(method(printOperationDidRun:success:contextInfo:))]
            fn did_run(&self, _operation: *mut AnyObject, success: bool, _info: *mut c_void) {
                if let Some(sender) = self.ivars().take() {
                    let _ = sender.send(success);
                }
            }
        }
    );

    impl PrintDelegate {
        fn new(mtm: MainThreadMarker, sender: Sender<bool>) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(Cell::new(Some(sender)));
            unsafe { objc2::msg_send![super(this), init] }
        }
    }

    /// Export target: write to `tmp` at a fixed paper size, no panels.
    pub struct FileJob {
        pub tmp: PathBuf,
        pub size: (f64, f64),
        pub landscape: bool,
    }

    /// Runs the webview print operation, reporting success through `done`.
    /// `Some(job)` saves silently to a file; `None` shows the system print
    /// panel. Must be called on the main thread.
    pub fn run_print(
        webview_ptr: *mut c_void,
        ns_window_ptr: *mut c_void,
        job: Option<&FileJob>,
        done: Sender<bool>,
    ) -> Result<(), String> {
        let mtm = MainThreadMarker::new().ok_or_else(|| "not on the main thread".to_string())?;
        if webview_ptr.is_null() || ns_window_ptr.is_null() {
            return Err("webview is unavailable".to_string());
        }
        // SAFETY: Tauri hands us a live WKWebView and its NSWindow.
        let webview: &WKWebView = unsafe { &*(webview_ptr as *const WKWebView) };
        let window: &objc2_app_kit::NSWindow = unsafe { &*(ns_window_ptr as *const _) };

        let info = NSPrintInfo::sharedPrintInfo().copy();
        info.setTopMargin(36.0);
        info.setBottomMargin(36.0);
        info.setLeftMargin(36.0);
        info.setRightMargin(36.0);
        info.setHorizontallyCentered(false);
        info.setVerticallyCentered(false);

        if let Some(job) = job {
            info.setPaperSize(NSSize::new(job.size.0, job.size.1));
            info.setOrientation(if job.landscape {
                NSPaperOrientation::Landscape
            } else {
                NSPaperOrientation::Portrait
            });
            let tmp_text = job.tmp.to_str().ok_or_else(|| "non-UTF-8 path".to_string())?;
            let url = NSURL::fileURLWithPath(&NSString::from_str(tmp_text));
            unsafe {
                let attributes = info.dictionary();
                attributes.setObject_forKey(
                    NSPrintSaveJob.as_ref(),
                    ProtocolObject::from_ref(NSPrintJobDisposition),
                );
                attributes.setObject_forKey(
                    url.as_ref(),
                    ProtocolObject::from_ref(NSPrintJobSavingURL),
                );
            }
        }

        let operation = unsafe { webview.printOperationWithPrintInfo(&info) };
        operation.setShowsPrintPanel(job.is_none());
        operation.setShowsProgressPanel(job.is_none());
        // A zero-frame print view yields blank pages on macOS 11+.
        if let Some(view) = operation.view() {
            view.setFrame(webview.bounds());
        }

        let delegate = PrintDelegate::new(mtm, done);
        unsafe {
            operation.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
                window,
                Some(delegate.as_ref()),
                Some(sel!(printOperationDidRun:success:contextInfo:)),
                std::ptr::null_mut(),
            );
        }
        // ponytail: the delegate is leaked so it outlives the modal operation
        // (AppKit does not retain it). One small object per run; upgrade to
        // storing it in app state if exports ever become high-frequency.
        std::mem::forget(delegate);
        Ok(())
    }
}

/// Runs the print operation on the main thread and waits off it for the
/// delegate's didRun callback. `Ok(success)`: false means failed or cancelled.
#[cfg(target_os = "macos")]
async fn run_print_operation(
    webview: tauri::Webview,
    job: Option<mac::FileJob>,
) -> Result<bool, String> {
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    webview
        .with_webview(move |platform| {
            let result =
                mac::run_print(platform.inner(), platform.ns_window(), job.as_ref(), done_tx);
            let _ = started_tx.send(result);
        })
        .map_err(|err| err.to_string())?;

    // Never block the main thread: wait for both channels off it.
    tauri::async_runtime::spawn_blocking(move || {
        started_rx
            .recv()
            .map_err(|_| "print setup did not report back".to_string())??;
        done_rx
            .recv()
            .map_err(|_| "print operation did not finish".to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

/// Exports the current webview to `path` as PDF.
#[tauri::command]
pub async fn export_pdf(
    webview: tauri::Webview,
    path: String,
    landscape: bool,
    paper: String,
    page_numbers: bool,
) -> Result<(), String> {
    let size = paper_size(&paper, landscape)?;
    let dest = std::path::PathBuf::from(&path);
    if !dest.is_absolute() {
        return Err("path must be absolute".to_string());
    }
    if !dest
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
    {
        return Err("path must end in .pdf".to_string());
    }
    let dir = dest
        .parent()
        .ok_or_else(|| "path has no parent directory".to_string())?;
    let name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "invalid file name".to_string())?;
    let tmp = dir.join(format!(".{name}.mdr-tmp.pdf"));

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (webview, size, tmp, page_numbers);
        Err("unsupported platform".to_string())
    }

    #[cfg(target_os = "macos")]
    {
        let job = mac::FileJob { tmp: tmp.clone(), size, landscape };
        let outcome = match run_print_operation(webview, Some(job)).await {
            Ok(true) => Ok(()),
            Ok(false) => Err("print operation failed".to_string()),
            Err(err) => Err(err),
        };

        match outcome {
            Ok(()) => finish_export(&tmp, &dest, page_numbers),
            Err(err) => {
                let _ = std::fs::remove_file(&tmp);
                Err(err)
            }
        }
    }
}

/// Opens the system print panel for the current webview and resolves once it
/// is done. A cancelled panel is not an error.
#[tauri::command]
pub async fn print_document(webview: tauri::Webview) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        run_print_operation(webview, None).await.map(|_| ())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = webview;
        Err("unsupported platform".to_string())
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use objc2::AllocAnyThread;
    use objc2_foundation::{NSString, NSURL};
    use objc2_pdf_kit::{PDFDocument, PDFPage};

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("md-reader-pdf-test-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn ns_url(path: &std::path::Path) -> objc2::rc::Retained<NSURL> {
        NSURL::fileURLWithPath(&NSString::from_str(path.to_str().unwrap()))
    }

    #[test]
    fn stamp_numbers_every_page() {
        let dir = temp_dir("stamp");
        let path = dir.join("doc.pdf");
        unsafe {
            let doc = PDFDocument::new();
            for i in 0..3 {
                doc.insertPage_atIndex(&PDFPage::new(), i);
            }
            assert!(doc.writeToURL(&ns_url(&path)));
        }

        stamp_page_numbers(&path).unwrap();

        unsafe {
            let doc = PDFDocument::initWithURL(PDFDocument::alloc(), &ns_url(&path)).unwrap();
            assert_eq!(doc.pageCount(), 3);
            for i in 0..3 {
                let text = doc.pageAtIndex(i).unwrap().string().unwrap().to_string();
                assert!(
                    text.contains(&(i + 1).to_string()),
                    "page {i} text {text:?} lacks {}",
                    i + 1
                );
            }
        }
    }

    #[test]
    fn stamp_keeps_uri_links() {
        use objc2_foundation::{NSPoint, NSRect, NSSize};
        use objc2_pdf_kit::{PDFAnnotation, PDFAnnotationSubtypeLink};

        let dir = temp_dir("links");
        let path = dir.join("doc.pdf");
        let target = NSURL::URLWithString(&NSString::from_str("https://example.com/a")).unwrap();
        let rect = NSRect::new(NSPoint::new(72.0, 600.0), NSSize::new(120.0, 20.0));
        unsafe {
            let doc = PDFDocument::new();
            let page = PDFPage::new();
            let link = PDFAnnotation::initWithBounds_forType_withProperties(
                PDFAnnotation::alloc(),
                rect,
                PDFAnnotationSubtypeLink,
                None,
            );
            link.setURL(Some(&target));
            page.addAnnotation(&link);
            doc.insertPage_atIndex(&page, 0);
            assert!(doc.writeToURL(&ns_url(&path)));
        }

        stamp_page_numbers(&path).unwrap();

        unsafe {
            let doc = PDFDocument::initWithURL(PDFDocument::alloc(), &ns_url(&path)).unwrap();
            let page = doc.pageAtIndex(0).unwrap();
            let link = page
                .annotations()
                .iter()
                .find(|a| a.URL().is_some_and(|u| u.absoluteString() == target.absoluteString()))
                .expect("stamped page lost its URI link");
            let got = link.bounds();
            assert!(
                (got.origin.x - 72.0).abs() < 1.0 && (got.origin.y - 600.0).abs() < 1.0,
                "link moved to {got:?}"
            );
        }
    }

    #[test]
    fn stamp_keeps_rotated_orientation() {
        let dir = temp_dir("rotated");
        let path = dir.join("doc.pdf");
        let shown = |page: &PDFPage| unsafe {
            let b = page.boundsForBox(objc2_pdf_kit::PDFDisplayBox::MediaBox);
            if page.rotation().rem_euclid(180) == 90 {
                (b.size.height, b.size.width)
            } else {
                (b.size.width, b.size.height)
            }
        };
        let before = unsafe {
            let doc = PDFDocument::new();
            let page = PDFPage::new();
            page.setRotation(90);
            doc.insertPage_atIndex(&page, 0);
            assert!(doc.writeToURL(&ns_url(&path)));
            shown(&page)
        };
        assert!(before.0 > before.1, "fixture is not landscape: {before:?}");

        stamp_page_numbers(&path).unwrap();

        unsafe {
            let doc = PDFDocument::initWithURL(PDFDocument::alloc(), &ns_url(&path)).unwrap();
            let page = doc.pageAtIndex(0).unwrap();
            assert_eq!(shown(&page), before);
            let text = page.string().unwrap().to_string();
            assert!(text.contains('1'), "page text {text:?} lacks its number");
            let at = page.characterBoundsAtIndex(text.find('1').unwrap() as isize);
            assert!(
                at.origin.y < 40.0 && (at.origin.x - before.0 / 2.0).abs() < 20.0,
                "number not at the visual bottom centre: {at:?}"
            );
        }
    }

    #[test]
    fn failed_stamp_leaves_destination_untouched() {
        let dir = temp_dir("failed-stamp");
        let dest = dir.join("out.pdf");
        let tmp = dir.join(".out.mdr-tmp.pdf");
        std::fs::write(&dest, b"old").unwrap();
        std::fs::write(&tmp, b"not a pdf at all").unwrap();

        assert!(finish_export(&tmp, &dest, true).is_err());
        assert_eq!(std::fs::read(&dest).unwrap(), b"old");
        assert!(!tmp.exists());
    }

    #[test]
    fn paper_size_points() {
        assert_eq!(paper_size("a4", false).unwrap(), (595.0, 842.0));
        assert_eq!(paper_size("letter", true).unwrap(), (792.0, 612.0));
        assert!(paper_size("x", false).is_err());
    }
}
