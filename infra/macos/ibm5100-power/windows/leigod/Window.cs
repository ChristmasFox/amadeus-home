using System;
using System.IO;
using System.Linq;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using Windows.Globalization;
using Windows.Media.Ocr;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

class Window {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dest, uint flags);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Rectangle rect);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool EnumWindows(Callback cb, IntPtr arg);
    [DllImport("user32.dll")] static extern int GetClassName(IntPtr h, System.Text.StringBuilder text, int n);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    delegate bool Callback(IntPtr h, IntPtr arg);
    static readonly string Dir = AppDomain.CurrentDomain.BaseDirectory;
    static readonly List<string> Report = new List<string>();
    static IntPtr win;
    static int owner;

    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags,bool inherit,uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [StructLayout(LayoutKind.Sequential)]
    struct LastInput { public uint size,time; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput input);
    static uint InputTime() {
        var input=new LastInput { size=8 };
        if(!GetLastInputInfo(ref input))throw new InvalidOperationException();
        return input.time;
    }
    static uint lastInput;
    static volatile bool done;
    static bool changed;
    static IntPtr previous;
    // Electron may activate itself even after a nonactivating show. Never override a
    // switch to another app. Do not log foreground window titles or process names.
    static void Guard(string folder) {
        while(!done) {
            if(InputTime()!=lastInput)return;
            var current=GetForegroundWindow();
            if(current!=IntPtr.Zero && current!=previous) {
                int pid;
                GetWindowThreadProcessId(current,out pid);
                try {
                    using(var p=Process.GetProcessById(pid)){
                        bool ours=(p.ProcessName=="leigod" || p.ProcessName=="leigod_launcher") &&
                            String.Equals(Path.GetDirectoryName(p.MainModule.FileName),folder,StringComparison.OrdinalIgnoreCase);
                        if(!ours) previous=current;
                        else if(previous!=IntPtr.Zero && IsWindowVisible(previous) && !IsIconic(previous)
                                && GetForegroundWindow()==current) {
                            changed=true;
                            SetForegroundWindow(previous);
                        }
                    }
                } catch(Exception) { }
            }
            Thread.Sleep(30);
        }
    }
    static Point clockPoint;
    static bool dimmed;
    static bool BrightClock(Bitmap image) {
        int bright=0;
        for(int y=0;y<image.Height/15;y+=2)
            for(int x=image.Width*3/5;x<image.Width*9/10;x+=2) {
                var c=image.GetPixel(x,y);
                if(c.R>195 && c.G>195 && c.B>195) bright++;
            }
        return bright>image.Width*image.Height/5000;
    }
    // Locate the red time control in the title bar, then OCR a high-contrast copy.
    static Point PauseControl(Bitmap image) {
        int height=image.Height/15;
        int width=image.Width;
        int left=width,right=0,top=height,bottom=0;
        for (int y=0;y<height;y+=2) for(int x=width*3/5;x<width*9/10;x+=2) {
            Color p=image.GetPixel(x,y);
            if (p.R>175 && p.G<100 && p.B<110) {
                left=Math.Min(x,left);right=Math.Max(x,right);
                top=Math.Min(y,top);bottom=Math.Max(y,bottom);
            }
        }
        if(right-left<45 || bottom-top<16 || right-left>width/7 ||
           (right-left)<(bottom-top)*2 || (right-left)>(bottom-top)*4)return Point.Empty;
        var box=new Rectangle(left,top,right-left+1,bottom-top+1);
        using(var crop=new Bitmap(box.Width*3+48,box.Height*3+48,PixelFormat.Format32bppRgb)){
            using(var g=Graphics.FromImage(crop)){
                g.Clear(Color.White);
                g.DrawImage(image,new Rectangle(24,24,box.Width*3,box.Height*3),box,GraphicsUnit.Pixel);
            }
            for(int y=24;y<crop.Height-24;y++)for(int x=24;x<crop.Width-24;x++){
                var c=crop.GetPixel(x,y);
                crop.SetPixel(x,y,c.G>145 && c.B>145 ? Color.Black : Color.White);
            }
            var lines=Recognize(crop);
            if(Normalize(lines.Text)=="暂停时长")return new Point((left+right)/2,(top+bottom)/2);
        }
        return Point.Empty;
    }
    static Point promo;
    static bool dismissed;
    // Only the winter campaign with a red bow, gold banner and a circled X.
    static Point WinterClose(Bitmap b) {
        int w=b.Width,h=b.Height;
        if(Math.Abs((double)w/h-1.6)>.03)return Point.Empty;
        foreach(int x in new[]{45,50,55}){
            var bow=b.GetPixel(w*x/100,h*30/100);
            var gold=b.GetPixel(w*x/100,h*70/100);
            if(bow.R<190 || bow.G>75 || bow.B>100 ||
               gold.R<205 || gold.G<130 || gold.G>235 || gold.B>90)return Point.Empty;
        }
        Func<int,int,bool> white=(x,y)=>{
            var c=b.GetPixel(x,y);
            return c.R>150 && c.G>170 && c.B>180;
        };
        int r=(int)Math.Round(w*.0116);
        Point found=Point.Empty;
        for(int y=h*25/100;y<h*27/100;y++)for(int x=w*72/100;x<w*74/100;x++){
            if(!white(x,y))continue;
            int hits=0;
            for(int i=0;i<32;i++){
                double a=i*Math.PI/16;
                for(int d=r-1;d<=r+1;d++){
                    if(white(x+(int)Math.Round(d*Math.Cos(a)),y+(int)Math.Round(d*Math.Sin(a)))){
                        hits++; break;
                    }
                }
            }
            if(hits<29)continue;
            int arms=0;
            foreach(int dx in new[]{-1,1})foreach(int dy in new[]{-1,1}){
                int k=r/4;
                if(white(x+dx*k,y+dy*k) && !white(x+dx*k,y) && !white(x,y+dy*k))arms++;
            }
            if(arms!=4)continue;
            if(!found.IsEmpty && (Math.Abs(found.X-x)>2 || Math.Abs(found.Y-y)>2))return Point.Empty;
            found=new Point(x,y);
        }
        return found;
    }
    static OcrResult Read() {
        Rectangle r;
        int pid;
        GetWindowThreadProcessId(win, out pid);
        if (pid != owner || !GetClientRect(win, out r) || r.Width < 700 || r.Height < 400 ||
            r.Width > 4096 || r.Height > 3000) throw new InvalidOperationException();
        using (var bitmap = new Bitmap(r.Width, r.Height, PixelFormat.Format32bppRgb)) {
            using (var g = Graphics.FromImage(bitmap)) {
                var h = g.GetHdc();
                bool ok = PrintWindow(win,h,3);
                g.ReleaseHdc(h);
                if (!ok) throw new InvalidOperationException();
            }
            clockPoint=PauseControl(bitmap);
            dimmed=clockPoint.IsEmpty && !BrightClock(bitmap);
            promo=dimmed && !dismissed && (request[0]=="open" || request[0]=="start")
                ? WinterClose(bitmap) : Point.Empty;
            return Recognize(bitmap);
        }
    }
    static OcrResult Recognize(Bitmap bitmap) {
        var r=new Rectangle(0,0,bitmap.Width,bitmap.Height);
        using(var writer=new DataWriter()){
            var pixels = bitmap.LockBits(r,ImageLockMode.ReadOnly,PixelFormat.Format32bppRgb);
            byte[] bytes = new byte[pixels.Stride * r.Height];
            Marshal.Copy(pixels.Scan0,bytes,0,bytes.Length);
            bitmap.UnlockBits(pixels);
            writer.WriteBytes(bytes);
            using (var image = SoftwareBitmap.CreateCopyFromBuffer(writer.DetachBuffer(), BitmapPixelFormat.Bgra8,
                    r.Width,r.Height,BitmapAlphaMode.Ignore)) {
                var engine = OcrEngine.TryCreateFromLanguage(new Language("zh-Hans-CN"));
                var op=engine.RecognizeAsync(image);
                for(int i=0;i<100 && op.Status==Windows.Foundation.AsyncStatus.Started;i++) Thread.Sleep(50);
                return op.GetResults();
            }
        }
    }
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, int msg, IntPtr w, IntPtr l);
    [DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();
    static bool Idle() {
        if (Process.GetCurrentProcess().SessionId!=WTSGetActiveConsoleSessionId() ||
            Process.GetProcessesByName("TslGame").Length!=0) return false;
        using(var apps=Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Valve\Steam\Apps")) {
            if(apps==null)return false;
            foreach(var id in apps.GetSubKeyNames())using(var app=apps.OpenSubKey(id)){
                if (app!=null && Convert.ToInt32(app.GetValue("Running",0))!=0) return false;
            }
        }
        return true;
    }
    static string[] request;
    static string Normalize(string value) {return value.Replace(" ","").Trim();}
    static Point Center(OcrLine line) {
        var first=line.Words.First().BoundingRect;
        var last=line.Words.Last().BoundingRect;
        return new Point((int)((first.X+last.Right)/2),(int)((first.Y+last.Bottom)/2));
    }
    static Rectangle bounds;
    static bool Match(OcrLine line, string label, string zone) {
        var p=Center(line);
        string text=Normalize(line.Text);
        if(label=="title"){
            if(!request.Skip(1).Any(name=>Normalize(name)==text))return false;
        } else if (text!=label) return false;
        double x=(double)p.X/bounds.Width, y=(double)p.Y/bounds.Height;
        if(zone=="side") return x<.20 && y>.31;
        if(zone=="game") return x>.25 && x<.70 && y>.08 && y<.24;
        if(zone=="clock") return x>.55 && x<.95 && y<.065;
        return x>.2 && x<.45 && y>.3 && y<.78;
    }
    static OcrLine Find(OcrResult data,string label,string zone) {
        return data.Lines.Where(l=>Match(l,label,zone)).SingleOrDefault();
    }
    static string Decide(OcrResult data,out Point hit) {
        hit=Point.Empty;
        if(!promo.IsEmpty){hit=promo;return "winter_close";}
        if(dimmed)return "obstructed";
        var side=Find(data,"title","side");
        var title=Find(data,"title","game");
        var start=Find(data,"开始加速","action");
        var paused=Find(data,"开启时长","clock");
        var clock=Find(data,"暂停时长","clock");
        if (title==null) {
            if(side==null || paused==null || clock!=null)return "needs_attention";
            hit=Center(side);
            return "selectable";
        }
        if (!clockPoint.IsEmpty && paused==null && start==null) {
            hit=clockPoint;
            return "timing";
        }
        if (start==null || paused==null || clock!=null || !clockPoint.IsEmpty)return "needs_attention";
        hit=Center(start);
        return "ready";
    }
    static void Inspect() {
        request=File.ReadAllLines(Path.Combine(Dir,"request"));
        string mode=request[0];
        Point first,second;
        if(!GetClientRect(win,out bounds))return;
        string state=Decide(Read(),out first);
        Report.Add(state);
        bool permitted=state=="winter_close" || (mode=="open" && state=="selectable") || (mode=="start" && state=="ready") ||
                       (mode=="pause" && state=="timing");
        if(!permitted) {
            if (state!="obstructed" && mode!="inspect" && !(mode=="open" && state=="ready")){
                Report.Clear(); Report.Add("needs_attention");
            }
            return;
        }
        Thread.Sleep(200);
        if (Decide(Read(),out second)!=state || first!=second || !Idle() || InputTime()!=lastInput) {
            Report.Clear(); Report.Add("unsafe_or_changed"); return;
        }
        int pid;
        Rectangle current;
        GetWindowThreadProcessId(win,out pid);
        if(pid!=owner || IsIconic(win) || !IsWindowVisible(win) || !GetClientRect(win,out current) ||
           bounds!=current) throw new InvalidOperationException();
        var desktop=OpenInputDesktop(0,false,1);
        if(desktop==IntPtr.Zero)throw new InvalidOperationException();
        CloseDesktop(desktop);
        if(InputTime()!=lastInput)throw new InvalidOperationException();
        var pos=(IntPtr)((second.Y<<16)|second.X);
        if(!PostMessage(win,512,IntPtr.Zero,pos) || !PostMessage(win,513,(IntPtr)1,pos) ||
           !PostMessage(win,514,IntPtr.Zero,pos))throw new InvalidOperationException();
        Thread.Sleep(1350);
        if(state=="winter_close"){
            dismissed=true;
            Report.Clear();
            Inspect();
            return;
        }
        if (mode=="open") {
            Report.Clear(); Report.Add(Decide(Read(),out second)); return;
        }
        Report.Add("clicked");
        if (mode=="pause") {
            for (int i=0;i<4;i++) {
                var after=Read();
                if (!dimmed && Find(after,"开启时长","clock")!=null && clockPoint.IsEmpty) {
                    Report.Add("pause_verified");break;
                }
                Thread.Sleep(400);
            }
        }
    }
    [MTAThread] static int Main() {
        bool restore=false;
        var fg=GetForegroundWindow();
        Thread guard=null;
        try {
            SetProcessDPIAware();
            if(!Idle()) {Report.Add("game_running");return 1;}
            if (!new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator)) return 2;
            var desktop=OpenInputDesktop(0,false,1);
            if(desktop==IntPtr.Zero || fg==IntPtr.Zero){Report.Add("locked");return 4;}
            CloseDesktop(desktop);
            string launcher=Path.Combine(Dir,"launcher");
            bool cold=File.Exists(launcher);
            string file=File.ReadAllText(cold ? launcher : Path.Combine(Dir,"client"));
            lastInput=InputTime();
            previous=fg;
            guard=new Thread(()=>Guard(Path.GetDirectoryName(file)));
            guard.IsBackground=true;
            guard.Start();
            if(cold){
                if(!Idle() || InputTime()!=lastInput){Report.Add("unsafe_or_changed");return 4;}
                var info=new ProcessStartInfo(file) {UseShellExecute=false, WorkingDirectory=Path.GetDirectoryName(file),
                    WindowStyle=ProcessWindowStyle.Minimized, CreateNoWindow=true};
                using(var process=Process.Start(info)) { Thread.Sleep(6500); }
                Report.Add("client_starting");return 0;
            }
            var ids=File.ReadAllLines(Path.Combine(Dir,"pids")).Select(int.Parse).ToArray();
            List<IntPtr> targets=new List<IntPtr>();
            EnumWindows(delegate(IntPtr h,IntPtr arg) {
                int pid;
                GetWindowThreadProcessId(h,out pid);
                if (!ids.Contains(pid) || !IsWindowVisible(h)) return true;
                var name=new System.Text.StringBuilder(128);
                GetClassName(h,name,128);
                if (name.ToString()=="Chrome_WidgetWin_1") targets.Add(h);
                return true;
            }, IntPtr.Zero);
            if (targets.Count!=1) {Report.Add(targets.Count>1?"obstructed":"window_unavailable");return 3;}
            win=targets[0];
            GetWindowThreadProcessId(win,out owner);
            restore=IsIconic(win);
            if (restore) {ShowWindowAsync(win,4);Thread.Sleep(900);}
            Inspect();
            return 0;
        } catch(Exception e) {Report.Add(e.GetType().Name);return 5;}
        finally {
            if (restore) {ShowWindowAsync(win,7);Thread.Sleep(250);}
            Thread.Sleep(400);
            done=true;
            if(guard!=null)guard.Join(300);
            Report.Add("focus_intervention="+changed);
            Report.Add("focus_unchanged="+(fg==GetForegroundWindow()));
            File.WriteAllLines(Path.Combine(Dir,"result.txt"),Report);
        }
    }
}
