package io.lazurio.app.tailnet

/**
 * The tailnet helper as a library (helpers/tailnet/mobile.go). It is the same helper the desktop
 * app starts as a process, and it is spoken to in the same messages (proto/lazurio/app).
 */
object TailnetLibrary {
    init {
        System.loadLibrary("lazurio_tailnet")
    }

    /**
     * Has one whole conversation over four pipes and returns when it ends, 0 after an orderly end.
     * The library takes the descriptors over and closes them. [phone] carries the phone's own
     * events, a JSON object each: its networks first, then every change and every return. [said]
     * carries what only a phone hears from the library, in the same form: the person's sign-in.
     */
    @JvmStatic external fun serve(input: Int, output: Int, phone: Int, said: Int): Int
}
