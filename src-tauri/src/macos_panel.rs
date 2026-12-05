use objc2::runtime::{AnyClass, AnyObject, Bool};
use objc2::{define_class, ClassType, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationPolicy, NSPanel, NSWindow,
    NSWindowAnimationBehavior, NSWindowCollectionBehavior, NSWindowStyleMask,
};
use tauri::{Runtime, WebviewWindow};

define_class!(
    #[unsafe(super(NSPanel))]
    #[thread_kind = MainThreadOnly]
    #[name = "CliptureDrawerPanel"]
    struct CliptureDrawerPanel;

    impl CliptureDrawerPanel {
        #[unsafe(method(canBecomeKeyWindow))]
        fn can_become_key_window(&self) -> Bool {
            Bool::YES
        }

        #[unsafe(method(canBecomeMainWindow))]
        fn can_become_main_window(&self) -> Bool {
            Bool::NO
        }
    }
);

fn fullscreen_collection_behavior() -> NSWindowCollectionBehavior {
    NSWindowCollectionBehavior::CanJoinAllSpaces
        | NSWindowCollectionBehavior::Stationary
        | NSWindowCollectionBehavior::IgnoresCycle
        | NSWindowCollectionBehavior::FullScreenAuxiliary
}

fn apply_panel_flags(ns_win_ptr: *mut std::ffi::c_void) {
    if ns_win_ptr.is_null() {
        return;
    }
    unsafe {
        let panel = &*(ns_win_ptr as *const NSPanel);
        let window: &NSWindow = panel;

        // Ensure non-activating panel style mask is set without adding titlebar decorations.
        let style = window.styleMask() | NSWindowStyleMask::NonactivatingPanel;
        window.setStyleMask(style);

        panel.setFloatingPanel(true);
        panel.setBecomesKeyOnlyIfNeeded(false);
        panel.setWorksWhenModal(true);

        window.setHidesOnDeactivate(false);
        window.setCanHide(false);
        window.setAnimationBehavior(NSWindowAnimationBehavior::None);
        window.setCollectionBehavior(fullscreen_collection_behavior());
        // Sit above fullscreen apps, fullscreen toolbars, video players, and menu bars.
        window.setLevel(1500);
    }
}

/// Switches NSApplication activation policy to Accessory so the floating panel
/// can appear over native macOS Fullscreen Spaces without triggering a Space switch.
/// Must be called on the main thread.
pub fn set_activation_policy_accessory() {
    unsafe {
        let mtm = MainThreadMarker::new_unchecked();
        let app = NSApplication::sharedApplication(mtm);
        if app.activationPolicy() != NSApplicationActivationPolicy::Accessory {
            app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
        }
    }
}

/// Restores NSApplication activation policy to Regular when the main window is shown.
/// Must be called on the main thread.
pub fn set_activation_policy_regular() {
    unsafe {
        let mtm = MainThreadMarker::new_unchecked();
        let app = NSApplication::sharedApplication(mtm);
        if app.activationPolicy() != NSApplicationActivationPolicy::Regular {
            app.setActivationPolicy(NSApplicationActivationPolicy::Regular);
        }
    }
}

/// Returns whether the native drawer panel is currently visible on the active Space.
/// Must be called on the main thread.
pub fn is_drawer_visible<R: Runtime>(win: &WebviewWindow<R>) -> bool {
    let Ok(ns_win_ptr) = win.ns_window() else {
        return false;
    };
    if ns_win_ptr.is_null() {
        return false;
    }
    unsafe {
        let window = &*(ns_win_ptr as *const NSWindow);
        window.isVisible() && window.isOnActiveSpace() && window.isKeyWindow()
    }
}

/// Converts the drawer `NSWindow` into a non-activating `NSPanel` capable of
/// appearing above native macOS Fullscreen Spaces without switching Spaces.
/// Must be called on the main thread.
pub fn configure_drawer_panel<R: Runtime>(win: &WebviewWindow<R>) {
    let Ok(ns_win_ptr) = win.ns_window() else {
        return;
    };
    if ns_win_ptr.is_null() {
        return;
    }
    let panel_cls = CliptureDrawerPanel::class();
    unsafe {
        objc2::ffi::object_setClass(
            ns_win_ptr as *mut AnyObject,
            panel_cls as *const AnyClass,
        );
    }
    apply_panel_flags(ns_win_ptr);
}

/// Shows the drawer panel over the active Space (including native Fullscreen Spaces)
/// and makes it the key window for keyboard input without activating the application.
/// Must be called on the main thread.
pub fn show_drawer_panel<R: Runtime>(win: &WebviewWindow<R>) {
    let Ok(ns_win_ptr) = win.ns_window() else {
        return;
    };
    if ns_win_ptr.is_null() {
        return;
    }
    // Re-apply flags before ordering front in case macOS reset collectionBehavior/level.
    apply_panel_flags(ns_win_ptr);
    unsafe {
        let window = &*(ns_win_ptr as *const NSWindow);
        window.orderOut(None);
        window.orderFrontRegardless();
        window.makeKeyWindow();
    }
}

/// Hides the drawer panel without disturbing the active fullscreen application.
/// Must be called on the main thread.
pub fn hide_drawer_panel<R: Runtime>(win: &WebviewWindow<R>) {
    let Ok(ns_win_ptr) = win.ns_window() else {
        return;
    };
    if ns_win_ptr.is_null() {
        return;
    }
    unsafe {
        let window = &*(ns_win_ptr as *const NSWindow);
        window.orderOut(None);
    }
}
