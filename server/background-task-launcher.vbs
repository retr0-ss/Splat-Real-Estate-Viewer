' Zamanlanmis PowerShell gorevlerini gorunur pencere acmadan guvenli argumanlarla baslatir.

Option Explicit

Const ExitUsage = 64
Const ExitMissingFile = 66

Dim fileSystem
Dim shell
Dim mode
Dim scriptDirectory
Dim powershellPath
Dim scriptPath
Dim scriptArguments
Dim command

If WScript.Arguments.Count <> 1 Then
  WScript.Quit ExitUsage
End If

Set fileSystem = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

mode = LCase(WScript.Arguments.Item(0))
scriptDirectory = fileSystem.GetParentFolderName(WScript.ScriptFullName)
powershellPath = shell.ExpandEnvironmentStrings("%SystemRoot%") & _
  "\System32\WindowsPowerShell\v1.0\powershell.exe"
scriptArguments = ""

Select Case mode
  Case "viewer"
    scriptPath = fileSystem.BuildPath(scriptDirectory, "viewer-startup.ps1")
    scriptArguments = " start"
  Case "watchdog"
    scriptPath = fileSystem.BuildPath(scriptDirectory, "viewer-watchdog.ps1")
  Case "backup"
    scriptPath = fileSystem.BuildPath(scriptDirectory, "postgres-maintenance.ps1")
    scriptArguments = " backup"
  Case Else
    WScript.Quit ExitUsage
End Select

If Not fileSystem.FileExists(powershellPath) Then
  WScript.Quit ExitMissingFile
End If
If Not fileSystem.FileExists(scriptPath) Then
  WScript.Quit ExitMissingFile
End If

command = QuoteArgument(powershellPath) & _
  " -NoProfile -NonInteractive -WindowStyle Hidden" & _
  " -ExecutionPolicy Bypass -File " & QuoteArgument(scriptPath) & _
  scriptArguments

WScript.Quit shell.Run(command, 0, True)

Function QuoteArgument(value)
  QuoteArgument = Chr(34) & Replace(CStr(value), Chr(34), Chr(34) & Chr(34)) & Chr(34)
End Function
