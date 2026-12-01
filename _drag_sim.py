
import ctypes, time
u = ctypes.windll.user32
u.SetCursorPos(1345, 649)
time.sleep(0.6)
# 左键按下
u.mouse_event(0x0002, 0, 0, 0, 0)
time.sleep(0.15)
# 分 20 步往右下拖 160px
for i in range(20):
    u.mouse_event(0x0001, 8, 6, 0, 0)
    time.sleep(0.03)
time.sleep(0.2)
u.mouse_event(0x0004, 0, 0, 0, 0)
time.sleep(0.3)
print('dragged')
