param([int]$WindowId,[int]$TestPid,[switch]$MessageOnly)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class GridMouse {
 public struct Point {public int X,Y;}
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h,int msg,int w,int l);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,[Out]int[] bounds);
 [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref Point p);
 [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point p);
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h,out int pid);
 [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int height,int flags);
 [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point p);
 [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h,int flag);
 [DllImport("user32.dll")] public static extern void mouse_event(int flags,int x,int y,int data,IntPtr extra);
}
'@
[void][GridMouse]::SetProcessDPIAware()
function Invoke-GridMouseStep([int]$X,[int]$Y,[ValidateSet('down','up','click','burst','reverseBurst','paced','pacedUp','type')][string]$Action){
$windowOwner=0
[void][GridMouse]::GetWindowThreadProcessId($WindowId,[ref]$windowOwner)
if(!$TestPid -or $windowOwner -ne $TestPid){throw "Not the fixture window owner=$windowOwner requested=$TestPid"}
$p=New-Object GridMouse+Point
$p.X=$X
$p.Y=$Y
if(![GridMouse]::ClientToScreen($WindowId,[ref]$p)){throw 'Window unavailable'}
if($MessageOnly){
 if($Action -eq 'type'){
  [void][GridMouse]::PostMessage($WindowId,256,65,0x1e0001)
  [void][GridMouse]::PostMessage($WindowId,257,65,0xc01e0001)
  return
 }
 if($Action -eq 'click'){
  $localPoint=($Y -shl 16) -bor ($X -band 65535)
  [void][GridMouse]::PostMessage($WindowId,512,0,$localPoint)
  [void][GridMouse]::PostMessage($WindowId,513,1,$localPoint)
  [void][GridMouse]::PostMessage($WindowId,514,0,$localPoint)
  return
 }
 $xy=($p.Y -shl 16) -bor ($p.X -band 65535)
 $deltas=switch($Action){
  up {120}
  down {-120}
  burst {for($i=0;$i -lt 12;$i++){-30}}
  reverseBurst {for($i=0;$i -lt 12;$i++){30}}
  paced {for($i=0;$i -lt 12;$i++){-30}}
  pacedUp {for($i=0;$i -lt 12;$i++){30}}
 }
 foreach($delta in $deltas){
  if(![GridMouse]::PostMessage($WindowId,522,($delta -shl 16),$xy)){throw 'Native wheel delivery failed'}
  if($Action -like 'paced*'){Start-Sleep -Milliseconds 13}
 }
 return
}
[void][GridMouse]::SetWindowPos($WindowId,[IntPtr](-1),0,0,0,0,3)
[void][GridMouse]::SetForegroundWindow($WindowId)
Start-Sleep -Milliseconds 50
for($attempt=0;$attempt -lt 30;$attempt++){
 $target=[GridMouse]::WindowFromPoint($p)
 $root=[GridMouse]::GetAncestor($target,2)
 if($root -eq [IntPtr]$WindowId -and [GridMouse]::GetForegroundWindow() -eq [IntPtr]$WindowId){break}
 Start-Sleep -Milliseconds 100
}
if($root -ne [IntPtr]$WindowId){
 $bounds=[int[]]::new(4)
 [void][GridMouse]::GetWindowRect($WindowId,$bounds)
 throw "Test window covered root=$root expected=$WindowId point=$($p.X),$($p.Y) fg=$([GridMouse]::GetForegroundWindow()) minimized=$([GridMouse]::IsIconic($WindowId)) visible=$([GridMouse]::IsWindowVisible($WindowId)) rect=$($bounds -join ',')"
}
$old=New-Object GridMouse+Point
$now=New-Object GridMouse+Point
if(![GridMouse]::GetCursorPos([ref]$old) -or ![GridMouse]::SetCursorPos($p.X,$p.Y)){throw 'Cursor unavailable'}
try {
 Start-Sleep -Milliseconds 80
 if(![GridMouse]::GetCursorPos([ref]$now)){throw 'Cursor read failed'}
 if($now.X -ne $p.X -or $now.Y -ne $p.Y){throw "Cursor moved during check. Wanted $($p.X),$($p.Y), got $($now.X),$($now.Y)"}
 if([GridMouse]::GetForegroundWindow() -ne [IntPtr]$WindowId){throw 'Test lost foreground window'}
 if([GridMouse]::GetAncestor([GridMouse]::WindowFromPoint($now),2) -ne [IntPtr]$WindowId){throw 'Test lost pointer target'}
 switch($Action){
  down {[GridMouse]::mouse_event(2048,0,0,-120,0)}
  up {[GridMouse]::mouse_event(2048,0,0,120,0)}
  click {[GridMouse]::mouse_event(6,0,0,0,0)}
 }
 Start-Sleep -Milliseconds 100
}finally{
 if([GridMouse]::GetCursorPos([ref]$now) -and $now.X -eq $p.X -and $now.Y -eq $p.Y){[void][GridMouse]::SetCursorPos($old.X,$old.Y)}
}
}
while($null -ne ($step=[Console]::ReadLine())){
 try {
  $request=$step|ConvertFrom-Json
  Invoke-GridMouseStep $request.x $request.y $request.action
  [Console]::WriteLine('ok')
 }catch{
  [Console]::WriteLine($_.Exception.Message)
  exit 1
 }
}
