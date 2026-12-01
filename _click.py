import ctypes, time
u = ctypes.windll.user32
u.SetCursorPos(406, 484)
time.sleep(0.25)
u.mouse_event(0x0002, 0, 0, 0, 0)
time.sleep(0.10)
u.mouse_event(0x0004, 0, 0, 0, 0)
print('clicked')
